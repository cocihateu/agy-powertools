import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {selectUpstreamVersion,resolveUpstreamVersions} from '../scripts/resolve-upstream-versions.mjs';
const json=value=>JSON.stringify(value,null,2)+'\n';
function repo(t){const folder=fs.mkdtempSync(path.join(os.tmpdir(),'pt-upstream-sync-'));t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));const git=(...args)=>execFileSync('git',['-C',folder,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']});git('init','--initial-branch=main');git('config','user.name','Test');git('config','user.email','test@example.invalid');git('config','core.autocrlf','false');git('config','commit.gpgsign','false');git('config','core.hooksPath',path.join(folder,'no-hooks'));return {folder,git};}
test('historical fork build stamp resolves to upstream source version while retaining new upstream metadata',()=>{
 const base={name:'agy-powertools',version:'2.19.17',dependencies:{a:'1'}};
 const ours={...base,version:'2.19.17-native.0'};
 const theirs={...base,version:'2.19.18',dependencies:{a:'2'}};
 assert.deepEqual(JSON.parse(selectUpstreamVersion('package.json',json(base),json(ours),json(theirs))),theirs);
});
test('version helper refuses non-version fork changes, unsupported paths and invalid versions',()=>{
 const base={name:'agy-powertools',version:'2.19.17'};
 assert.throws(()=>selectUpstreamVersion('package.json',json(base),json({...base,version:'2.19.17-native.0',custom:'keep-me'}),json({...base,version:'2.19.18'})),/Non-version/);
 assert.throws(()=>selectUpstreamVersion('lib/native-host.mjs','{}','{}','{}'),/manual/);
 assert.throws(()=>selectUpstreamVersion('package.json',json(base),json(base),json({...base,version:'bad'})),/Invalid/);
});
test('Git merge resolves version-only divergence without deleting the fork API commit',t=>{
 const {folder,git}=repo(t),file=path.join(folder,'package.json');const base={name:'agy-powertools',version:'2.19.17'};
 fs.writeFileSync(file,json(base));git('add','.');git('commit','-m','upstream base');git('branch','upstream');
 fs.writeFileSync(file,json({...base,version:'2.19.17-native.0'}));fs.writeFileSync(path.join(folder,'api.txt'),'native-api-preserved');git('add','.');git('commit','-m','fork API');const forkCommit=git('rev-parse','HEAD').trim();
 git('switch','upstream');fs.writeFileSync(file,json({...base,version:'2.19.18'}));git('add','.');git('commit','-m','upstream release');const upstreamCommit=git('rev-parse','HEAD').trim();git('switch','main');
 assert.throws(()=>git('merge','--no-commit','upstream'));
 assert.deepEqual(resolveUpstreamVersions(folder),['package.json']);assert.equal(git('diff','--name-only','--diff-filter=U').trim(),'');git('commit','-m','merged safely');
 git('merge-base','--is-ancestor',forkCommit,'HEAD');git('merge-base','--is-ancestor',upstreamCommit,'HEAD');assert.equal(fs.readFileSync(path.join(folder,'api.txt'),'utf8'),'native-api-preserved');assert.equal(JSON.parse(fs.readFileSync(file)).version,'2.19.18');
 // A subsequent release now merges directly, without native build stamps in source.
 git('switch','upstream');fs.writeFileSync(file,json({...base,version:'2.19.19'}));git('add','.');git('commit','-m','next release');git('switch','main');git('merge','--no-edit','upstream');
 assert.equal(JSON.parse(fs.readFileSync(file)).version,'2.19.19');assert.equal(fs.readFileSync(path.join(folder,'api.txt'),'utf8'),'native-api-preserved');
});
test('source conflict stops automatic resolution before changing even a version file',t=>{
 const {folder,git}=repo(t),file=path.join(folder,'package.json');const base={name:'agy-powertools',version:'1.0.0'};
 fs.writeFileSync(file,json(base));fs.writeFileSync(path.join(folder,'code.txt'),'base\n');git('add','.');git('commit','-m','base');git('branch','upstream');
 fs.writeFileSync(file,json({...base,version:'1.0.0-native.0'}));fs.writeFileSync(path.join(folder,'code.txt'),'fork\n');git('add','.');git('commit','-m','fork');
 git('switch','upstream');fs.writeFileSync(file,json({...base,version:'1.0.1'}));fs.writeFileSync(path.join(folder,'code.txt'),'upstream\n');git('add','.');git('commit','-m','upstream');git('switch','main');assert.throws(()=>git('merge','--no-commit','upstream'));
 const before=fs.readFileSync(file,'utf8');assert.throws(()=>resolveUpstreamVersions(folder),/manual/);assert.equal(fs.readFileSync(file,'utf8'),before);assert.match(git('diff','--name-only','--diff-filter=U'),/code.txt/);
 git('merge','--abort');assert.equal(fs.readFileSync(path.join(folder,'code.txt'),'utf8'),'fork\n');
});


test('sync workflow tracks full upstream beta and retains safe conflict review', () => {
 const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
 const workflow = fs.readFileSync(path.join(root, '.github/workflows/sync-upstream.yml'), 'utf8');
 assert.match(workflow, /git fetch upstream beta/);
 assert.match(workflow, /git merge --no-commit --no-ff upstream\/beta/);
 assert.doesNotMatch(workflow, /git (?:fetch upstream main|merge[^\n]*upstream\/main)/);
 assert.match(workflow, /git merge --abort/);
});

test('beta source versions resolve without removing upstream prerelease metadata', () => {
 const base={name:'agy-powertools',version:'2.20.0-beta.19'};
 const ours={...base,version:'2.20.0-beta.19.fork-native.1'};
 const theirs={...base,version:'2.20.0-beta.20',description:'new upstream beta'};
 assert.deepEqual(JSON.parse(selectUpstreamVersion('package.json',json(base),json(ours),json(theirs))),theirs);
});
