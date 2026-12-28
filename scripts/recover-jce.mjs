// node recover-jce.mjs input.aes archive/v1/... output
// Supply the backup key via a protected pipe on stdin. Never put it in arguments.
import { readFileSync,writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
const [file,objectKey,out]=process.argv.slice(2);
if (!out || !/^archive\/v1\/(db|media|check)\/.+\.aes$/.test(objectKey)) throw Error('Specify input, original NCP object key and a NEW output path');
if (process.stdin.isTTY) throw Error('Use a protected stdin pipe. Do not type keys into the console.');
const hex=readFileSync(0,'utf8').trim();
if(!/^[0-9a-f]{64}$/i.test(hex))throw Error('Expected a 32-byte key');
const key=await crypto.subtle.importKey('raw',Buffer.from(hex,'hex'),'AES-GCM',false,['decrypt']);
const data=readFileSync(file);
const body=Buffer.from(await crypto.subtle.decrypt({
  name:'AES-GCM',iv:data.subarray(0,12),additionalData:Buffer.from(objectKey)
},key,data.subarray(12)));
const unpack=objectKey.endsWith('.json.gz.aes')?gunzipSync(body):body;
if(objectKey.endsWith('.json.gz.aes')){
  const doc=JSON.parse(unpack);
  if(doc.version!==1||!doc.tables||!Object.values(doc.tables).every(s=>typeof s==='string'&&Array.isArray(JSON.parse(s))))throw Error('Invalid data');
}
writeFileSync(out,unpack,{flag:'wx',mode:0o600});
console.log('Verified and recovered.');
