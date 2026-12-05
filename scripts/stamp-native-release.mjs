import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const run=process.argv[2];
if(!/^\d{1,10}$/.test(run||''))throw Error('Expected a numeric CI build number');
const pkg=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
const base=pkg.version.replace(/[-+].*$/,'');
if(!/^\d+\.\d+\.\d+$/.test(base))throw Error('Invalid upstream version');
// Separate increasing fork builds even when upstream did not bump its version.
// The native channel is a prerelease channel, never mistaken for upstream main.
const version=`${base}-native.${run}`;
for(const file of ['package.json','plugin.json']){const p=path.join(root,file),obj=JSON.parse(fs.readFileSync(p,'utf8'));obj.version=version;fs.writeFileSync(p,JSON.stringify(obj,null,2)+'\n');}
const sidecar=path.join(root,'sidecars/inspector/sidecar.json'),manifest=JSON.parse(fs.readFileSync(sidecar,'utf8'));manifest.env.AGY_POWERTOOLS_VERSION=version;fs.writeFileSync(sidecar,JSON.stringify(manifest,null,2)+'\n');
const lock=path.join(root,'package-lock.json');if(fs.existsSync(lock)){const value=JSON.parse(fs.readFileSync(lock,'utf8'));value.version=version;if(value.packages?.[''])value.packages[''].version=version;fs.writeFileSync(lock,JSON.stringify(value,null,2)+'\n');}
console.log(version);
