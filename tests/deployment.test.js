import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import databaseConfig from '../src/database/options.cjs';
import { shutdownServer, listen, serverPort } from '../src/utils/serverLifecycle.js';
const {databaseOptions}=databaseConfig;

test('runtime and migrations use explicit verified TLS options', async()=>{
 assert.deepEqual(databaseOptions({NODE_ENV:'production',DB_SSL:'false'}).dialectOptions,{});
 assert.deepEqual(databaseOptions({NODE_ENV:'development'}).dialectOptions,{});
 assert.equal(databaseOptions({NODE_ENV:'production'}).dialectOptions.ssl.rejectUnauthorized,true);
 assert.throws(()=>databaseOptions({DB_SSL:'maybe'}),/DB_SSL/);
 for(const param of ['sslmode=require','sslrootcert=cert.pem','ssl=false'])assert.throws(()=>databaseOptions({DATABASE_URL:'postgres://user:password@db/store?'+param}),/SSL query/);
 const dir=await mkdtemp(join(tmpdir(),'shopkit-ca-'));
 try {const path=join(dir,'ca.pem');await writeFile(path,'CA fixture');assert.equal(databaseOptions({DB_SSL:'true',DB_SSL_CA_FILE:path}).dialectOptions.ssl.ca,'CA fixture');}
 finally{await rm(dir,{recursive:true,force:true});}
 assert.throws(()=>databaseOptions({DB_SSL:'true',DB_SSL_CA_FILE:'/missing/shopkit/ca.pem'}),/ENOENT/);
});
test('configurable server port rejects malformed values',()=>{
 assert.equal(serverPort(''),3000);assert.equal(serverPort('8080'),8080);
 for(const value of ['0','65536','3x','3.5','-1'])assert.throws(()=>serverPort(value),/PORT/);
});
test('shutdown drains in-flight HTTP request before closing database', async()=>{
 let release,entered;
 const began=new Promise(resolve=>{entered=resolve;});
 const waiting=new Promise(resolve=>{release=resolve;});
 const server=createServer(async(req,res)=>{entered();await waiting;res.end('finished');});
 await listen(server,0,'127.0.0.1');
 const request=fetch(`http://127.0.0.1:${server.address().port}`).then(r=>r.text());
 await began;
 let databaseClosed=false;
 const closing=shutdownServer(server,async()=>{databaseClosed=true;},1000);
 assert.equal(databaseClosed,false);release();assert.equal(await request,'finished');await closing;assert.equal(databaseClosed,true);
});
test('shutdown deadline terminates stuck requests and listen rejects occupied port',async()=>{
 const server=createServer(()=>{});await listen(server,0,'127.0.0.1');
 const other=createServer();await assert.rejects(listen(other,server.address().port,'127.0.0.1'),e=>e.code==='EADDRINUSE');
 const request=fetch(`http://127.0.0.1:${server.address().port}`).catch(()=>null);
 // Wait for the request to enter, so a stuck request prevents graceful close.
 await new Promise(resolve=>server.once('request',resolve));
 await assert.rejects(shutdownServer(server,async()=>{},30),/deadline/);await request;
});
test('production deployment separates dependencies, image code and internal ports',async()=>{
 const dockerfile=await readFile(new URL('../Dockerfile',import.meta.url),'utf8');
 assert.ok(!dockerfile.includes('COPY --from=builder /app .'));
 assert.match(dockerfile,/AS migrations/);assert.match(dockerfile,/npm ci --omit=dev/);
 const compose=await readFile(new URL('../docker-compose.prod.yml',import.meta.url),'utf8');
 assert.ok(!compose.includes('./src:'));assert.ok(!compose.includes('5432:5432'));assert.ok(!compose.includes('3000:3000'));
 assert.match(compose,/service_completed_successfully/);assert.match(compose,/service_healthy/);
 const pkg=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'));
 assert.equal(pkg.dependencies.nodemon,undefined);assert.ok(pkg.devDependencies.nodemon);
});
