import { S3Client, GetObjectCommand, PutObjectCommand, ListObjectsV2Command } from "npm:@aws-sdk/client-s3@3.758.0";
const endpoint = "https://kr.object.ncloudstorage.com";
const filesBucket = "jce-score-files-26kr";
const backupBucket = "jce-score-backup-26kr";
function makeS3(kind: "FILES" | "BACKUP") {
  const env = (s: string) => Deno.env.get("JCE_NCP_"+kind+"_"+s) || "";
  const accessKeyId = env("ID"), secretAccessKey = env("KEY");
  if (!accessKeyId || !secretAccessKey) throw new Error("storage not configured");
  return new S3Client({region:"kr-standard", endpoint, forcePathStyle:true, maxAttempts:2,
    requestChecksumCalculation:"WHEN_REQUIRED", responseChecksumValidation:"WHEN_REQUIRED",
    credentials:{accessKeyId,secretAccessKey}});
}
type Listed = {key:string; etag:string; size:number; updated:string};
async function listKeys(client:S3Client,prefix:string,Bucket=filesBucket) {
  const rows:Listed[]=[];
  let token:string|undefined;
  do {
    const r=await client.send(new ListObjectsV2Command({Bucket,Prefix:prefix,ContinuationToken:token,MaxKeys:1000}));
    for(const f of r.Contents||[]) if(f.Key && f.ETag && !f.Key.endsWith("/"))rows.push({
      key:f.Key,etag:f.ETag,size:Number(f.Size||0),updated:f.LastModified?.toISOString()||""});
    if(r.IsTruncated && (!r.NextContinuationToken||r.NextContinuationToken===token))throw Error("incomplete list");
    token=r.IsTruncated?r.NextContinuationToken:undefined;
  }while(token);
  return rows;
}
import postgres from "npm:postgres@3.4.7";
const db = postgres(Deno.env.get("SUPABASE_DB_URL")!,{prepare:false, max:1, idle_timeout:3, connect_timeout:8});
Deno.serve(async req=>{
  const tok=req.headers.get("x-jce-job") || "";
  if(req.method!=="POST" || !/^[0-9a-f]{64}$/.test(tok)) return new Response(null,{status:403});
  try {
    const [ok]=await db`select 1 from vault.decrypted_secrets where name='jce_backup_trigger_v1' and decrypted_secret=${tok}`;
    if(!ok) return new Response(null,{status:403});
    return Response.json(await run(await req.json()));
  }catch(e:any){return Response.json({ok:false,code: String(e?.code || e?.name || "error").slice(0,40),status:e?.$metadata?.httpStatusCode},{status:500})}
});
const enc=new TextEncoder(),d=new TextDecoder();
const Backup=makeS3("BACKUP");
const Archive="archive/v1/";
async function keyForArchive(){
  const [r]=await db`select decode(decrypted_secret,'hex') as k from vault.decrypted_secrets where name='jce_archive_aes_v1'`;
  return crypto.subtle.importKey("raw",r.k,{name:"AES-GCM"},false,["encrypt","decrypt"]);
}
async function saveVerified(key:CryptoKey, dest:string, data:Uint8Array){
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const payload=new Uint8Array(12+16+data.length);
  payload.set(iv);
  payload.set(new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:enc.encode(dest)},key,data)),12);
  const ref={Bucket:backupBucket,Key:dest};
  await Backup.send(new PutObjectCommand({...ref,Body:payload,ContentType:"application/octet-stream"}));
  const body=await (await Backup.send(new GetObjectCommand(ref))).Body?.transformToByteArray();
  if(!body||body.length!==payload.length)throw Error("readback");
  const restored=new Uint8Array(await crypto.subtle.decrypt({name:"AES-GCM",iv:body.subarray(0,12),additionalData:enc.encode(dest)},key,body.subarray(12)));
  if(restored.length!==data.length||restored.some((v,i)=>v!==data[i]))throw Error("verify");
  return restored;
}
async function snapshot(key:CryptoKey,tag:string,trial:boolean){
  const tables=await db.begin("isolation level repeatable read read only",async tx=>{
    const names=await tx`select tablename as name from pg_tables where schemaname='public' order by tablename`;
    const out:Record<string,string>={};
    for(const {name} of names){
      if(!/^[a-z][a-z0-9_]+$/.test(name))throw Error("name");
      const [row]=trial?await tx`select '[{"test":"가나다"}]' as data`:
        await tx`select coalesce(json_agg(t)::text,'[]') as data from ${tx('public.'+name)} t`;
      out[name]=row.data;
    }
    return out;
  });
  const doc={version:1,at:new Date().toISOString(),trial,tables};
  const compressed=await new Response(new Blob([JSON.stringify(doc)]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
  const dest=Archive+(trial?"check/":"db/")+tag+"-"+crypto.randomUUID()+".json.gz.aes";
  const plain=await saveVerified(key,dest,new Uint8Array(compressed));
  const checked=await new Response(new Blob([plain]).stream().pipeThrough(new DecompressionStream("gzip"))).json();
  if(!Object.keys(tables).length||Object.keys(tables).some(t=>checked.tables[t]!==tables[t]))throw Error("db verify");
  return {dest,items:Object.keys(tables).length,bytes:plain.length};
}
async function media(key:CryptoKey,trial:boolean){
  const sources=trial?["checks/connection-v1.txt"]:["homework-photos/","mock-reports/"];
  const items=(await Promise.all(sources.map(p=>listKeys(Backup,p)))).flat();
  const done=new Map<string,Set<string>>();
  if(!trial)for(const r of await db`select src,etag from jce_archive.objects`){
    if(!done.has(r.src))done.set(r.src,new Set());
    done.get(r.src)!.add(r.etag);
  }
  const pending=items.filter(f=>!done.get(f.key)?.has(f.etag));
  if(trial&&pending.length!==1)throw Error("missing probe");
  let bytes=0,count=0;
  for(const f of pending.slice(0,40)){
    if(bytes>=24*1024*1024)break;
    if(f.size>11*1024*1024)throw Error("size");
    const r=await Backup.send(new GetObjectCommand({Bucket:filesBucket,Key:f.key}));
    if(r.ETag!==f.etag){await r.Body?.transformToByteArray();continue}
    const data=await r.Body?.transformToByteArray();
    if(!data||data.length!==f.size)throw Error("media read");
    const dest=Archive+"media/"+f.key+"/"+crypto.randomUUID()+".aes";
    const restored=await saveVerified(key,dest,data);
    if(trial&&d.decode(restored)!=="Storage verification only")throw Error("probe");
    if(!trial)await db`insert into jce_archive.objects(src,etag,dest,bytes) values(${f.key},${f.etag},${dest},${data.length}) on conflict (src,etag) do nothing`;
    bytes+=data.length; count++;
  }
  return {items:count,bytes,pending:pending.length-count};
}
async function run(b:any){
  if(!["trial","media","db"].includes(b.action))return {ok:false};
  const day=new Date(Date.now()+9*3600*1000).toISOString().slice(0,10);
  const [job]=await db`insert into jce_archive.runs(task) select ${b.action}::text where not exists(select 1 from jce_archive.runs where task=${b.action} and status='running' and started>now()-interval '3 minutes') returning id`;
  if(!job)return {ok:false,busy:true};
  try{
    const key=await keyForArchive();
    const result:any=b.action==="media"?await media(key,false):await snapshot(key,day,b.action==="trial");
    if(b.action==="trial")result.media=await media(key,true);
    await db`update jce_archive.runs set finished=now(),status='verified',items=${result.items},bytes=${result.bytes},note=${result.dest||'remaining '+result.pending} where id=${job.id}`;
    return {ok:true,...result};
  }catch(e:any){
    const code=String(e?.code||e?.name||'failure').slice(0,50);
    await db`update jce_archive.runs set finished=now(),status='failed',note=${code} where id=${job.id}`;
    throw e;
  }
}
