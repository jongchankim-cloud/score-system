import { S3Client, GetObjectCommand, PutObjectCommand, HeadObjectCommand, ListObjectsV2Command, DeleteObjectCommand } from "npm:@aws-sdk/client-s3@3.758.0";
import { getSignedUrl } from "npm:@aws-sdk/s3-request-presigner@3.758.0";
const endpoint = "https://kr.object.ncloudstorage.com";
const filesBucket = "jce-score-files-26kr";
function makeS3(kind: "FILES") {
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
async function eachLimit<T>(arr:T[],n:number,fn:(v:T)=>Promise<void>){
  let i=0;
  await Promise.all(Array.from({length:Math.min(n,arr.length)},async()=>{while(i<arr.length)await fn(arr[i++])}));
}

const storeClient=makeS3("FILES");
function fileRef(group:string,path:string){
  const ok=group==='homework-photos'?/^[1-9]\d*\/[1-9]\d*-[0-9a-f-]{36}\.jpg$/.test(path):
    group==='mock-reports'&&/^(?:[1-9]\d*\/[1-9]\d*|w[1-9]\d*\/(?:[1-9]\d*|paper))\.pdf$/.test(path);
  if(!ok)throw Error("invalid file reference");
  return {Bucket:filesBucket,Key:group+"/"+path};
}
async function writeLink(group:string,path:string,bytes:number){
  const photo=group==="homework-photos";
  if(!Number.isSafeInteger(bytes)||bytes<1||bytes>(photo?3:10)*1024*1024)throw Error("invalid file length");
  const cmd=new PutObjectCommand({...fileRef(group,path), ContentType:photo?"image/jpeg":"application/pdf",ContentLength:bytes});
  return getSignedUrl(storeClient,cmd,{expiresIn:photo?180:600,signableHeaders:new Set(["content-length","content-type"])});
}
async function readLink(group:string,path:string,ttl:number,check=false){
  const ref=fileRef(group,path);
  if(check){
    try{await storeClient.send(new HeadObjectCommand(ref))}
    catch(e:any){if(e?.$metadata?.httpStatusCode===404||e?.$metadata?.httpStatusCode===403)return null;throw e}
  }
  return getSignedUrl(storeClient,new GetObjectCommand(ref),{expiresIn:Math.min(600,ttl)});
}
async function removePaths(group:string,paths:string[]){
  const refs=paths.map(p=>fileRef(group,p));
  await eachLimit(refs,5,async ref=>{await storeClient.send(new DeleteObjectCommand(ref))});
}
async function usageNcp(){
  const result=new Map<string,{bucket:string,folder:string,files:number,bytes:number,newest:string}>();
  for(const bucket of ["homework-photos","mock-reports"]){
    for(const f of await listKeys(storeClient,bucket+"/")){
      const folder=f.key.split('/')[1], id=bucket+"/"+folder;
      const row=result.get(id)||{bucket,folder,files:0,bytes:0,newest:""};
      row.files++;row.bytes+=f.size;
      if(f.updated>row.newest)row.newest=f.updated;
      result.set(id,row);
    }
  }
  return [...result.values()];
}

export { listKeys, storeClient, readLink, writeLink, removePaths, usageNcp, eachLimit };
