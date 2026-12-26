import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile, spawnSync} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile),root=fileURLToPath(new URL('../',import.meta.url));
const PUBLIC_DOCS=['docs/branches.md','docs/broker-notes.md','docs/ci-workflow.md','docs/claude-channel.md','docs/dashboard.md','docs/large-rooms.md','docs/migration-v2.md','docs/opencode.md','docs/process-ownership.md','docs/publishing.md','docs/registry.md','docs/remote-agents.md','docs/runbook-backlog.md','docs/threat-model.md','docs/trust-model.md','docs/validation.md','docs/work-items.md'];
const RETIRED_LIBS=['broker','ledger','schema2','gateway','dashboard','mcp','codex','runtime','setup','client','remote','remote-host','remote-rooms','registry','registration','ownership','workitems','observability','gate','gitworktree','watch','attachments','bulk','compaction','pending','prune-plan','logwriter','datadir','tool-pages','opencode-plugin'];
const RETIRED_DEPS=['@modelcontextprotocol/sdk','cross-spawn','immer','jsonc-parser','smol-toml','ws','zod'];
const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'relay-release-'));
const npm=process.platform==='win32'?'npm.cmd':'npm',npmCli=process.env.npm_execpath;
const run=async(args,cwd=root)=>exec(npmCli?process.execPath:npm,npmCli?[npmCli,...args]:args,{cwd,env:{...process.env,npm_config_cache:path.join(tmp,'cache')},timeout:120000,maxBuffer:4*1024*1024});
try{
 const pkg=JSON.parse(await fs.readFile(path.join(root,'package.json'),'utf8'));
 const shrinkwrap=JSON.parse(await fs.readFile(path.join(root,'npm-shrinkwrap.json'),'utf8'));
 const lock=JSON.parse(await fs.readFile(path.join(root,'package-lock.json'),'utf8'));
 assert.deepEqual(lock,shrinkwrap,'Development and published dependency locks must agree');
 assert.equal(shrinkwrap.version,pkg.version);
 assert.equal(shrinkwrap.packages[''].version,pkg.version,'Lockfile root package version must match package.json');
 assert.equal(pkg.bin?.['agent-relay'],'bin/agent-relay.mjs','package.json must expose the agent-relay bin launcher');
 for(const dep of RETIRED_DEPS)assert.ok(!pkg.dependencies?.[dep],`Retired dependency still declared: ${dep}`);
 assert.equal(Object.keys(pkg.dependencies??{}).length,0,'The npm bin launcher must have zero runtime npm dependencies');
 const cargoToml=await fs.readFile(path.join(root,'Cargo.toml'),'utf8');
 const cargoMatch=cargoToml.match(/^version\s*=\s*"([^"]+)"/m);
 assert.ok(cargoMatch,'Cargo.toml must declare workspace version');
 assert.equal(cargoMatch[1],pkg.version,'Cargo.toml workspace version must match package.json');
 assert.equal(pkg.publishConfig?.provenance,true,'publishConfig.provenance must be true');
 assert.match(pkg.homepage,/^https:\/\//,'the homepage must be an absolute https URL');
 // The origin lives in one place: package.json's homepage. The site files have to
 // agree with it, or the published metadata would point somewhere else.
 const origin=pkg.homepage.replace(/\/+$/,'');
 const sitemap=await fs.readFile(path.join(root,'site','sitemap.xml'),'utf8');
 const robots=await fs.readFile(path.join(root,'site','robots.txt'),'utf8');
 assert.ok(sitemap.includes(`<loc>${origin}/</loc>`),'the sitemap must use the homepage origin');
 assert.ok(robots.includes(`Sitemap: ${origin}/sitemap.xml`),'robots.txt must use the homepage origin');
 const home=await fs.readFile(path.join(root,'site','index.html'),'utf8');
 assert.ok(home.includes(`rel="canonical" href="${origin}/"`),'the home page canonical must use the homepage origin');
 assert.equal(pkg.repository?.url,'git+https://github.com/Wearer-Lab/agent-relay.git');
 const changelog=await fs.readFile(path.join(root,'CHANGELOG.md'),'utf8');
 assert.ok(changelog.split(/\r?\n/).some(l=>l.startsWith(`## [${pkg.version}] - `)),`CHANGELOG.md needs a dated "## [${pkg.version}] - YYYY-MM-DD" section`);
 // Every version heading needs a link definition, or it renders as the
 // literal text "[0.8.0]" instead of a link.
 for(const [,version] of changelog.matchAll(/^## \[(\d+\.\d+\.\d+)\]/gmu)){
  assert.ok(changelog.includes(`[${version}]:`),`CHANGELOG.md has no link definition for ${version}`);
 }
 assert.ok(/^\[Unreleased\]: \S+compare\/v\d+\.\d+\.\d+\.\.\.HEAD/mu.test(changelog),
  'the Unreleased link must compare against the last released version');
 const lf=async f=>(await fs.readFile(path.join(root,f),'utf8')).replace(/\r\n/g,'\n'),ci=await lf('.github/workflows/ci.yml');
 assert.equal(await lf('docs/ci-workflow.yml'),ci,'docs/ci-workflow.yml must match .github/workflows/ci.yml');
 assert.ok((await lf('docs/ci-workflow.md')).includes(ci.trimEnd()),'docs/ci-workflow.md must embed .github/workflows/ci.yml');
 // The release workflow runs on tags; a tag build must match the package version.
 if(process.env.GITHUB_REF_TYPE==='tag')assert.equal(process.env.GITHUB_REF_NAME,`v${pkg.version}`,'Tag must match package.json version');
 assert.deepEqual(shrinkwrap.packages[''].dependencies??{},pkg.dependencies??{});
 const optionalDependencies=pkg.optionalDependencies??{};
 assert.equal(Object.keys(optionalDependencies).length,5,'package.json must declare the five platform optionalDependencies');
 assert.deepEqual(shrinkwrap.packages[''].optionalDependencies,optionalDependencies,'Lockfile root optionalDependencies must match package.json');
 const platformRoot=path.join(root,'packaging','npm');
 const platformPackages=await fs.readdir(platformRoot);
 assert.equal(platformPackages.length,5,'packaging/npm must contain five platform packages');
 for(const [name,version] of Object.entries(optionalDependencies)){
  assert.equal(version,pkg.version,`optionalDependency ${name} must be pinned to ${pkg.version}`);
  const locked=shrinkwrap.packages[`node_modules/${name}`];
  assert.ok(locked,`lockfile is missing optional platform package ${name}`);
  assert.equal(locked.version,pkg.version,`lockfile ${name} must match package.json version`);
  assert.equal(locked.optional,true,`lockfile ${name} must be marked optional`);
  const manifestPath=path.join(platformRoot,name.split('/')[1],'package.json');
  const manifest=JSON.parse(await fs.readFile(manifestPath,'utf8'));
  assert.equal(manifest.name,name,`${manifestPath} name must match its optionalDependency`);
  assert.equal(manifest.version,pkg.version,`${manifestPath} version must match package.json`);
  assert.ok(manifest.description,`${manifestPath} needs a description`);
  assert.equal(manifest.license,'MIT',`${manifestPath} license must be MIT`);
  assert.equal(manifest.publishConfig?.access,'public',`${manifestPath} publishConfig.access must be public`);
  assert.equal(manifest.publishConfig?.provenance,true,`${manifestPath} publishConfig.provenance must be true`);
  assert.equal(manifest.repository?.url,'git+https://github.com/Wearer-Lab/agent-relay.git',`${manifestPath} repository must match package.json`);
  assert.ok(manifest.files?.some(file=>/^bin\/agent-relay(?:\.exe)?$/.test(file)),`${manifestPath} must package its native binary`);
 }
 // Homebrew formula must be multi-arch, version-synced, em-dash free, and
 // paired with release automation that publishes the checksummed formula to the tap.
 const formula=await fs.readFile(path.join(root,'packaging','homebrew','agent-relay.rb'),'utf8');
 assert.ok(formula.includes('class AgentRelay < Formula'),'Homebrew formula class missing');
 assert.ok(formula.includes(`version "${pkg.version}"`),'Homebrew formula version must match package.json');
 assert.ok(!/—/.test(formula),'Homebrew formula must not contain em-dashes');
 for(const block of ['on_macos','on_arm','on_intel','on_linux'])assert.ok(formula.includes(block),`Homebrew formula missing ${block}`);
 for(const target of ['darwin-arm64','darwin-x64','linux-x64','linux-arm64']){
  assert.ok(formula.includes(`agent-relay-v${pkg.version}-${target}.tar.gz`),`Homebrew formula missing ${target} release archive URL`);
 }
 const formulaHashes=[...formula.matchAll(/sha256\s+"([0-9a-f]{64})"/g)];
 assert.equal(formulaHashes.length,4,'Homebrew formula must declare four arch sha256 checksums');
 const releaseV2=await fs.readFile(path.join(root,'.github','workflows','release-v2.yml'),'utf8');
 assert.ok(releaseV2.includes('scripts/update-homebrew-formula.mjs'),'release-v2.yml must regenerate the Homebrew formula from release checksums');
 assert.ok(releaseV2.includes('Wearer-Lab/homebrew-tap'),'release-v2.yml must publish the formula to Wearer-Lab/homebrew-tap');
 // Exercise the Homebrew generator with a release-like checksum manifest.
 const genTmp=await fs.mkdtemp(path.join(tmp,'homebrew-gen-'));
 const genHashes={};
 for(let i=1;i<=4;i++)genHashes[`agent-relay-v${pkg.version}-${['darwin-arm64','darwin-x64','linux-x64','linux-arm64'][i-1]}.tar.gz`]=String(i).repeat(64);
 const sumsPath=path.join(genTmp,'SHA256SUMS.txt');
 await fs.writeFile(sumsPath,Object.entries(genHashes).map(([name,hash])=>`${hash}  ${name}`).join('\n')+'\n');
 const genPath=path.join(genTmp,'agent-relay.rb');
 await exec(process.execPath,[path.join(root,'scripts','update-homebrew-formula.mjs'),'--version',pkg.version,'--checksums',sumsPath,'--out',genPath]);
 const generated=await fs.readFile(genPath,'utf8');
 for(const [name,hash] of Object.entries(genHashes))assert.ok(generated.includes(hash),`generated formula missing checksum for ${name}`);
 assert.ok(generated.includes(`agent-relay --version`),'generated formula test should check --version');
 await fs.writeFile(sumsPath,Object.entries(genHashes).slice(0,3).map(([name,hash])=>`${hash}  ${name}`).join('\n')+'\n');
 let missingChecksumFailed=false;
 try{await exec(process.execPath,[path.join(root,'scripts','update-homebrew-formula.mjs'),'--version',pkg.version,'--checksums',sumsPath,'--out',genPath]);}catch{missingChecksumFailed=true;}
 assert.ok(missingChecksumFailed,'Homebrew generator must fail when a release checksum is missing');
 const [packed]=JSON.parse((await run(['pack','--json','--ignore-scripts','--pack-destination',tmp])).stdout);
  for(const file of packed.files){
   assert.match(file.path,/^(bin\/[^/]+\.mjs|lib\/opencode-shim\.mjs|lib\/dashboard\/.+|scripts\/prepublish\.mjs$|docs\/[^/]+\.md$|README\.md$|CHANGELOG\.md$|LICENSE$|package\.json$|npm-shrinkwrap\.json$)/,`Unexpected published file: ${file.path}`);
  }
  for(const file of packed.files.filter(f=>/^lib\//.test(f.path)))
   assert.ok(file.path==='lib/opencode-shim.mjs'||file.path.startsWith('lib/dashboard/'),`Retired runtime module was published: ${file.path}`);
  for(const name of RETIRED_LIBS)
   assert.ok(!packed.files.some(f=>f.path===`lib/${name}.mjs`),`Retired runtime module was published: lib/${name}.mjs`);
  for(const file of packed.files.filter(f=>/^docs\/[^/]+\.md$/.test(f.path)))assert.ok(PUBLIC_DOCS.includes(file.path),`Unexpected published doc: ${file.path}`);
  for(const doc of PUBLIC_DOCS)assert.ok(packed.files.some(f=>f.path===doc),`Missing public doc ${doc}`);
 // Every module the packed launcher/shim reaches has to be in the archive.
 const imported=new Set();
 const sources=['bin/agent-relay.mjs','bin/agent-relay-v2.mjs','lib/opencode-shim.mjs'];
 for(const source of sources){
  const full=path.join(root,source);
  try{await fs.access(full);}catch{continue;}
  const text=await fs.readFile(full,'utf8');
  for(const [,specifier] of text.matchAll(/(?:from\s+|import\s*\(\s*)'(\.\.?\/[^']+)'/gu)){
   imported.add(path.posix.normalize(path.posix.join(path.posix.dirname(source),specifier)));
  }
 }
 for(const required of imported)assert.ok(packed.files.some(f=>f.path===required),`Missing ${required}, which the code imports`);
 const requiredFiles=['bin/agent-relay.mjs','lib/opencode-shim.mjs','lib/dashboard/index.html','lib/dashboard/pwa.html','lib/dashboard/assets/dashboard.css','lib/dashboard/assets/dashboard.js','lib/dashboard/assets/pwa.css','lib/dashboard/assets/pwa.js','lib/dashboard/assets/voice.js','lib/dashboard/assets/theme.js','lib/dashboard/assets/model.js','lib/dashboard/assets/logo.svg','lib/dashboard/assets/favicon.svg','lib/dashboard/assets/fonts/BubbledotICG-FinePos.woff2','lib/dashboard/assets/fonts/GeistPixel-Circle.woff2','lib/dashboard/assets/fonts/Inter-latin.woff2','CHANGELOG.md','npm-shrinkwrap.json'];
 for(const required of requiredFiles)assert.ok(packed.files.some(f=>f.path===required),`Missing ${required}`);
 // Validate the extracted artifact, rather than loading the source checkout.
 await exec('tar',['-xzf',path.join(tmp,packed.filename),'-C',tmp]);
 const cli=path.join(tmp,'package','bin','agent-relay.mjs');
 for(const script of ['bin/agent-relay.mjs','bin/agent-relay-v2.mjs','lib/opencode-shim.mjs','lib/dashboard/assets/dashboard.js','lib/dashboard/assets/pwa.js','lib/dashboard/assets/theme.js','lib/dashboard/assets/model.js'])
  await exec(process.execPath,['--check',path.join(tmp,'package',script)]);
 // Validate launcher argument/stdio/exit-code forwarding. Prefer the real Rust
 // binary; in a source checkout without one, a tiny executable stub stands in
 // for it on POSIX so the packed launcher itself is still exercised.
 const exe=process.platform==='win32'?'agent-relay.exe':'agent-relay';
 const candidates=[process.env.AGENT_RELAY_BIN,path.join(root,'target','release',exe)].filter(Boolean);
 let realBin=null;
 for(const candidate of candidates){try{await fs.access(candidate);realBin=candidate;break;}catch{}}
 let env={...process.env};
 delete env.AGENT_RELAY_BIN;
 let stub=null;
 if(realBin){env.AGENT_RELAY_BIN=realBin;}
 else if(process.platform!=='win32'){
  stub=path.join(tmp,'stub-agent-relay');
  await fs.writeFile(stub,`#!/bin/sh\ncase "$1" in\n  --version) echo "agent-relay ${pkg.version}" ;;\n  version) echo "${pkg.version}" ;;\n  --help) echo "Usage: agent-relay <COMMAND> daemon mcp" ;;\n  fail) echo "stub failure" >&2; exit 7 ;;\n  *) exit 2 ;;\nesac\n`,{mode:0o755});
  await fs.chmod(stub,0o755);
  env.AGENT_RELAY_BIN=stub;
 }
 if(realBin||stub){
  const version=spawnSync(process.execPath,[cli,'--version'],{encoding:'utf8',env});
  assert.equal(version.status,0,`launcher --version failed: ${version.stderr}`);
  assert.ok(version.stdout.trim()===`agent-relay ${pkg.version}`||version.stdout.trim()===pkg.version,`unexpected --version output: ${version.stdout}`);
  const versionCmd=spawnSync(process.execPath,[cli,'version'],{encoding:'utf8',env});
  assert.equal(versionCmd.status,0,`launcher version failed: ${versionCmd.stderr}`);
  assert.equal(versionCmd.stdout.trim(),pkg.version);
  const help=spawnSync(process.execPath,[cli,'--help'],{encoding:'utf8',env});
  assert.equal(help.status,0,`launcher --help failed: ${help.stderr}`);
  assert.ok(help.stdout.includes('daemon')&&help.stdout.includes('mcp'),'launcher help must reach the real CLI');
  if(stub){
   const failed=spawnSync(process.execPath,[cli,'fail'],{encoding:'utf8',env});
   assert.equal(failed.status,7,'launcher must propagate the child exit code');
   assert.match(failed.stderr,/stub failure/,'launcher must preserve stderr');
  }else{
   const unknown=spawnSync(process.execPath,[cli,'definitely-not-a-command'],{encoding:'utf8',env});
   assert.notEqual(unknown.status,0,'real CLI must still reject unknown commands through the launcher');
  }
 }
 const missing=spawnSync(process.execPath,[cli,'--version'],{encoding:'utf8',env:{...process.env,AGENT_RELAY_BIN:path.join(tmp,'missing-binary')}});
 assert.equal(missing.status,1);
 assert.match(missing.stderr,/AGENT_RELAY_BIN points at/,'missing binary must produce a helpful error');
 console.log(`Verified ${packed.filename}: ${packed.files.length} files, ${(packed.size/1024).toFixed(1)} KiB, zero-dependency launcher/CLI help and version pass.`);
}finally{await fs.rm(tmp,{recursive:true,force:true});}
