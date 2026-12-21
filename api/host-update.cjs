'use strict';
// Public host-update v1. Staging runs in the old host; promotion runs before any
// Powertools renderer code is imported on the next launch. No process scanning.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const REPO='https://github.com/cocihateu/agy-powertools';
const DIGEST=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
function atomic(file,value){fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});const temp=file+'.'+crypto.randomUUID()+'.tmp';try{fs.writeFileSync(temp,JSON.stringify(value)+'\n',{flag:'wx',mode:0o600});fs.renameSync(temp,file);}finally{fs.rmSync(temp,{force:true});}}
function pendingFile(dataDir){if(!path.isAbsolute(dataDir))throw Error('Update data directory must be absolute');return path.join(dataDir,'pending-native-update.json');}
function ownedDirectory(root){if(!path.isAbsolute(root)||!fs.lstatSync(root).isDirectory()||fs.lstatSync(root).isSymbolicLink()||fs.existsSync(path.join(root,'.git')))throw Error('Update target must be an installed, non-linked Powertools directory');const pkg=JSON.parse(fs.readFileSync(path.join(root,'plugin.json'),'utf8'));if(pkg.name!=='agy-powertools')throw Error('Not a Powertools installation');return pkg;}
function compatible(bundle){
 const entry=bundle.files.find(f=>f.path==='api/compatibility.json');if(!entry)throw Error('Upstream original packages do not contain Native API compatibility metadata');
 const c=JSON.parse(Buffer.from(entry.data,'base64').toString('utf8'));
 if(c.nativeProviderApi!==1||c.desktopHostApi!==1||c.updateApi!==1||c.releaseRepository!=='cocihateu/agy-powertools')throw Error('Incompatible fork release');
 for(const name of ['api/native-providers.mjs','api/desktop-host.mjs','api/network.mjs','api/host-update.cjs'])if(!bundle.files.some(f=>f.path===name))throw Error('Missing public API file');
 const project=bundle.files.find(f=>f.path==='project.json');if(!project||JSON.parse(Buffer.from(project.data,'base64')).githubUrl!==REPO)throw Error('Release points at an unsupported update repository');
}
async function download(url,fetcher,maxBytes){
 let target=new URL(url);
 for(let hop=0;hop<5;hop++){
  const release=target.origin==='https://github.com'&&target.pathname.startsWith('/cocihateu/agy-powertools/releases/download/');
  const asset=target.protocol==='https:'&&['release-assets.githubusercontent.com','objects.githubusercontent.com'].includes(target.hostname);
  if(target.username||target.password||!(release||asset))throw Error('Untrusted fork download URL');
  const response=await fetcher(target.href,{redirect:'manual',signal:AbortSignal.timeout(120000)});
  if([301,302,303,307,308].includes(response.status)){const location=response.headers.get('location');await response.body?.cancel();if(!location)throw Error('Missing redirect');target=new URL(location,target);continue;}
  if(!response.ok){await response.body?.cancel();throw Error('Fork download HTTP '+response.status);}
  if(!response.body)throw Error('Empty fork release response');
  const chunks=[];let size=0;for await(const chunk of response.body){size+=chunk.length;if(size>maxBytes)throw Error('Fork release exceeds size limit');chunks.push(chunk);}return Buffer.concat(chunks);
 }
 throw Error('Too many release redirects');
}
function sleepSync(ms){if(ms>0)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);}
function renameRetrySync(from,to,{retries=8,delayMs=75}={}){
 for(let attempt=0;;attempt++){
  try{fs.renameSync(from,to);return;}catch(error){
   if(attempt>=retries||!['EPERM','EACCES','EBUSY'].includes(error?.code))throw error;
   sleepSync(delayMs);
  }
 }
}
function promoteStageSync(stagePath,targetRoot){
 try{
  renameRetrySync(stagePath,targetRoot);
  return;
 }catch(error){
  if(error?.code!=='EXDEV')throw error;
 }
 const temp=path.join(path.dirname(targetRoot),'.powertools-native-promote-'+crypto.randomUUID());
 let created=false;
 try{
  fs.cpSync(stagePath,temp,{recursive:true,force:false,errorOnExist:true});
  created=true;
  renameRetrySync(temp,targetRoot);
  created=false;
 }finally{
  if(created)try{fs.rmSync(temp,{recursive:true,force:true});}catch{}
 }
 try{fs.rmSync(stagePath,{recursive:true,force:true});}catch{}
}
function acquireUpdateLock(dataDir,{pid=process.pid,now=()=>Date.now(),staleMs=15*60*1000,isAlive=owner=>{try{process.kill(owner,0);return true;}catch(error){if(error.code==='ESRCH')return false;if(error.code==='EPERM')return true;throw error;}}}={}){
 const file=path.join(dataDir,'native-update.lock');fs.mkdirSync(dataDir,{recursive:true,mode:0o700});
 const nonce=crypto.randomUUID();
 for(let attempt=0;attempt<2;attempt++){
  let fd;
  try{fd=fs.openSync(file,'wx',0o600);}catch(error){
   if(error.code!=='EEXIST')throw error;
   const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>4096)throw Error('Invalid update lock; manual review required');
   const saved=fs.readFileSync(file,'utf8');let owner;try{owner=JSON.parse(saved);}catch{throw Error('Incomplete update lock; manual review required');}
   if(owner.format!==1||!Number.isInteger(owner.pid)||owner.pid<=0||typeof owner.nonce!=='string')throw Error('Invalid update lock');
   const stale=Number.isFinite(owner.createdAt)&&now()-owner.createdAt>=staleMs;
   if(isAlive(owner.pid)&&!stale)throw Error('Another update is running');
   if(fs.readFileSync(file,'utf8')!==saved)throw Error('Update lock changed');
   fs.unlinkSync(file);continue;
  }
  try{fs.writeFileSync(fd,JSON.stringify({format:1,pid,nonce,createdAt:now()}));}finally{fs.closeSync(fd);}
  return ()=>{try{const owner=JSON.parse(fs.readFileSync(file,'utf8'));if(owner.nonce===nonce)fs.unlinkSync(file);}catch(error){if(error.code!=='ENOENT')throw error;}};
 }
 throw Error('Unable to acquire update lock');
}
async function stageHostUpdate({pluginDir,dataDir,expectedVersion,restart,fetcher,checkRelease,home=path.join(dataDir || '', 'maintenance-home'),env=process.env}={}){
 const current=ownedDirectory(pluginDir);const pending=pendingFile(dataDir);fs.mkdirSync(dataDir,{recursive:true,mode:0o700});
 const releaseLock=acquireUpdateLock(dataDir);let stage;
 try{
  if(fs.existsSync(pending))throw Error('An update is already staged; restart this host');
  const updates=await import('../lib/updates.mjs');const pkg=await import('../lib/package.mjs');const fetchImpl=fetcher||updates.createUpdateFetcher({dataDir,home,env});
  const release=await (checkRelease||updates.checkForUpdates)({currentVersion:current.version,project:{githubUrl:REPO,manualUpdatesOnly:true},fetcher:fetchImpl});
  if(release.status!=='available'||!release.canInstall||!release.asset)throw Error('No built compatible fork release is available');
  if(expectedVersion&&release.version!==expectedVersion)throw Error('Fork release changed; check again');
  if(!release.releaseUrl?.startsWith(REPO+'/releases/'))throw Error('Only this fork can supply installable updates');
  let expected=release.asset.sha256;
  if(!expected&&release.asset.checksumUrl){const text=(await download(release.asset.checksumUrl,fetchImpl,4096)).toString().trim();const match=/^([a-f0-9]{64})\s+\*?([^\r\n]+)$/i.exec(text);if(match?.[2]===release.asset.name)expected=match[1].toLowerCase();}
  if(!/^[a-f0-9]{64}$/i.test(expected||''))throw Error('Missing release checksum');
  const bytes=await download(release.asset.url,fetchImpl,16*1024*1024);if(DIGEST(bytes)!==expected.toLowerCase())throw Error('Release checksum mismatch');
  const bundle=pkg.decodePackage(bytes,release.version,{crossVersion:true});compatible(bundle);
  const suffix=crypto.randomUUID();const stagingDir=path.join(path.resolve(dataDir),'staging');fs.mkdirSync(stagingDir,{recursive:true,mode:0o700});if(fs.lstatSync(stagingDir).isSymbolicLink())throw Error('Staging directory must not be linked');stage=path.join(stagingDir,'.powertools-native-update-'+suffix);const backup=path.join(path.dirname(path.resolve(pluginDir)),'.powertools-native-backup-'+suffix);
  pkg.writePackage(bundle,stage,{crossVersion:true});
  atomic(pending,{format:1,pluginDir:path.resolve(pluginDir),stage,backup,version:bundle.version,oldVersion:current.version,files:bundle.files.map(f=>({path:f.path,sha256:f.sha256}))});
  stage=undefined;
  if(typeof restart==='function')restart();
  return {ok:true,status:'completed',version:bundle.version,restartRequired:true};
 }finally{releaseLock();if(stage)fs.rmSync(stage,{recursive:true,force:true});}
}
function relocateBackup(backupPath,dataDir,oldVersion){
 let dest,created=false;
 try{
  const backupsDir=path.join(path.resolve(dataDir),'backups');
  fs.mkdirSync(backupsDir,{recursive:true,mode:0o700});
  if(fs.lstatSync(backupsDir).isSymbolicLink())return backupPath;
  const suffix=path.basename(backupPath).replace(/^\.powertools-native-backup-/,'');
  const safeVer=String(oldVersion||'previous').replace(/[^a-zA-Z0-9._-]/g,'_');
  dest=path.join(backupsDir,'agy-powertools-'+safeVer+'-'+suffix);
  try{
   fs.renameSync(backupPath,dest);
   return dest;
  }catch(error){
   if(error?.code!=='EXDEV')throw error;
   if(fs.existsSync(dest))return backupPath;
   created=true;
   fs.cpSync(backupPath,dest,{recursive:true,force:false,errorOnExist:true});
   if(!fs.existsSync(path.join(dest,'plugin.json')))throw Error('Backup copy incomplete');
   fs.rmSync(backupPath,{recursive:true,force:true});
   return dest;
  }
 }catch{
  if(created&&dest)try{fs.rmSync(dest,{recursive:true,force:true});}catch{}
  return backupPath;
 }
}
function applyPendingHostUpdate({pluginDir,dataDir}={}){
 const file=pendingFile(dataDir);if(!fs.existsSync(file))return {applied:false};
 const plan=JSON.parse(fs.readFileSync(file,'utf8'));const root=path.resolve(pluginDir);
 if(plan.format!==1||plan.pluginDir!==root||!Array.isArray(plan.files)||plan.files.length>2000)throw Error('Invalid pending update');
 const stagingDir=path.join(path.resolve(dataDir),'staging');
 const stageParent=typeof plan.stage==='string'?path.dirname(plan.stage):'';
 const allowedStageParent=stageParent===path.dirname(root)||stageParent===stagingDir;
 if(!allowedStageParent||!/^\.powertools-native-update-[a-f0-9-]{36}$/.test(path.basename(plan.stage)))throw Error('Pending update escaped plugin parent');
 if(stageParent===stagingDir&&fs.existsSync(stagingDir)&&fs.lstatSync(stagingDir).isSymbolicLink())throw Error('Pending update escaped plugin parent');
 if(typeof plan.backup!=='string'||path.dirname(plan.backup)!==path.dirname(root)||!/^\.powertools-native-backup-[a-f0-9-]{36}$/.test(path.basename(plan.backup)))throw Error('Pending update escaped plugin parent');
 // A previous interrupted promotion leaves the old directory available to restore.
 if(!fs.existsSync(root)&&fs.existsSync(plan.backup))renameRetrySync(plan.backup,root);
 const current=ownedDirectory(root);if(current.version!==plan.oldVersion)throw Error('Installed version changed since staging');
 if(fs.existsSync(plan.backup)||!fs.existsSync(plan.stage)||fs.lstatSync(plan.stage).isSymbolicLink())throw Error('Staging state changed; manual review required');
 const expected=new Map(plan.files.map(f=>[f.path,f.sha256]));
 function verify(directory,relative=''){
  for(const name of fs.readdirSync(directory)){const file=path.join(directory,name),rel=relative?relative+'/'+name:name,stat=fs.lstatSync(file);if(stat.isSymbolicLink())throw Error('Linked update file');if(stat.isDirectory())verify(file,rel);else{if(!expected.has(rel)||DIGEST(fs.readFileSync(file))!==expected.get(rel))throw Error('Staged file mismatch');expected.delete(rel);}}
 }
 verify(plan.stage);if(expected.size)throw Error('Staged files missing');
 renameRetrySync(root,plan.backup);
 try{promoteStageSync(plan.stage,root);}catch(error){renameRetrySync(plan.backup,root);throw error;}
 fs.unlinkSync(file);return {applied:true,version:plan.version,backup:relocateBackup(plan.backup,dataDir,plan.oldVersion)};
}
function readPendingHostUpdateStatus({dataDir,currentVersion=''}={}){
 try{
  const file=pendingFile(dataDir);if(!fs.existsSync(file))return {status:'idle'};
  const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>1024*1024)return {status:'idle'};
  const plan=JSON.parse(fs.readFileSync(file,'utf8'));
  if(!plan||plan.format!==1||typeof plan.version!=='string'||!plan.version)return {status:'idle'};
  if(currentVersion&&plan.version===currentVersion)return {status:'idle'};
  return {status:'completed',version:plan.version,restartRequired:true};
 }catch{return {status:'idle'};}
}
module.exports={stageHostUpdate,applyPendingHostUpdate,readPendingHostUpdateStatus,compatible,acquireUpdateLock};
