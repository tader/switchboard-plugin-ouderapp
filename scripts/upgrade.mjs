// Run from the repository root with SWITCHBOARD_CORE pointing at a compatible checkout.
// Only synthetic accounts and a temporary Switchboard database are used.
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';

const core=resolve(process.env.SWITCHBOARD_CORE);
const load=name=>import(pathToFileURL(join(core,'server',name+'.ts')).href);
const root=mkdtempSync(join(tmpdir(),'plugin-upgrade-'));
process.env.SWITCHBOARD_DATA_DIR=root;
const database=await load('db');
const {run,one,initDb}=database;
const {initKey,encrypt,decrypt}=await load('crypto');
const {connectionStamp,protectSettings}=await load('plugins/upgrade-settings');
const {approve,saveDecision,isolatedPackage}=await load('plugins/sandbox/approval');
const {isolatedInstance}=await load('plugins/sandbox/instance');
const {inspectHost}=await load('plugins/migrate-host');
const {hostFields}=await load('plugins/sandbox/host-api');
const {adapterService}=await load('plugins/sandbox/auth-adapter');
const {featureField}=await load('plugins/sandbox/permissions');
const {connectionBindings}=await load('plugins/sandbox/local');

const id='ouderapp',path='',from='805111221e6298827bd6c7cae90aa19ed749f5f3';
const previousFiles=['index.js','openapi.js','plugin.json'];
const target='https://sample.ouderportaal.nl';
const settings={},options=[{feature:'write',enabledBy:'allowWrites'}];
const cases=[false,true].map(allowWrites=>[allowWrites?'editor':'reader','password',
  {portal:'sample',username:'demo',password:'synthetic-password',allowWrites}]);
const login=(auth,config)=>auth.connect({config});
function respond(url,method,body,headers) {
  assert.equal(url.origin,target);
  assert.equal(new Headers(headers).get('x-client-name'),'OuderApp');
  if(url.pathname==='/restservices-parent/parent') return Response.json({result:true,payload:{id:'demo',fullname:'Sample'}});
  assert.equal(method,'PUT');
  assert.ok(['/auth-api/login','/auth-api/token'].includes(url.pathname));
  const input=JSON.parse(body);
  assert.ok(input.deviceInfo.uuid);
  if(url.pathname==='/auth-api/login') assert.equal(input.password,'synthetic-password');
  else assert.equal(input.refreshToken,'synthetic-refresh');
  const claims=Buffer.from(JSON.stringify({exp:Math.floor(Date.now()/1000)+900})).toString('base64url');
  return Response.json({authToken:'demo.'+claims+'.test',refreshToken:input.refreshToken?'rotated':'synthetic-refresh',domainServerName:url.hostname});
}

try {
  const repo='tader/switchboard-plugin-'+id,to='b'.repeat(40);
  const old=join(root,'previous');
  mkdirSync(old);
  for (const file of previousFiles) writeFileSync(join(old,file),
    execFileSync('git',['show',from+':'+(path?path+'/':'')+file]));
  const legacy=(await import(pathToFileURL(join(old,previousFiles[0])).href)).default({settings}).services[0];
  const before=JSON.parse(readFileSync(join(old,'plugin.json')));
  const dir=join(root,'plugins',id);
  mkdirSync(dir,{recursive:true});
  const manifest=JSON.parse(readFileSync(join(path,'plugin.json')));
  for (const file of ['plugin.json',manifest.main,...manifest.modules,manifest.apiReference])
    writeFileSync(join(dir,file),readFileSync(join(path,file)));
  initKey();initDb();
  const source={type:'github',repo,path,commit:to};
  const pkg=isolatedPackage(dir,manifest,source);
  const adapter=manifest.permissions.required[0].rules[0].adapter;
  const features=pkg.declaration.optional.map(o=>o.feature);
  saveDecision(id,approve(pkg,'admin',features));
  const get=cid=>one('SELECT * FROM connections WHERE id=?',cid);
  run("INSERT INTO users(id,username,created_at) VALUES('u','sample',1)");
  const rows=[];
  for(const [key,method,config] of cases){
    const auth=legacy.authMethods.find(m=>m.id===method);
    globalThis.fetch=async (url,options)=>respond(new URL(url),options.method??'GET',options.body,options.headers);
    const result=await login(auth,config);
    run(`INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,account_label,config_enc,credentials_enc,created_at,updated_at)
      VALUES(?,'u',?,?,?,?,?,?,?,1,1)`,key,id,method,key,result.account.id??null,result.account.label,encrypt(result.config),encrypt(result.credentials));
    rows.push(get(key));
  }
  globalThis.fetch=()=>{throw new Error('Unexpected transport')};
  const retired=protectSettings({manifest:before,source:{...source,commit:from}},{manifest,source},
    encrypt(settings),rows.map(connectionStamp));
  run('INSERT INTO plugins(id,source,settings_enc) VALUES(?,?,?)',id,JSON.stringify(source),retired);
  const fields=hostFields({id,source,manifest});
  for (const row of rows) {
    const method=row.method_id;
    const transition={digest:pkg.digest,method,target,credentials:adapter.credentials,config:adapter.config,
      options,...(adapter.methods.find(m=>m.id===method).redirect?{application:true}:{})};
    const pin={id,repo,path,from,to,permissions:manifest.permissions,adapter:transition};
    for (const change of [{target:'https://example.invalid'},{digest:'0'.repeat(64)},{credentials:[]}])
      await assert.rejects(inspectHost({...pin,adapter:{...transition,...change}},row.id));
    const review=await inspectHost(pin,row.id);
    assert.doesNotMatch(JSON.stringify(review),/synthetic-secret|synthetic-refresh|synthetic-password/);
    database.db.exec('BEGIN IMMEDIATE');
    try {
      await inspectHost(pin,row.id,review.review);
      database.db.exec('COMMIT');
    } catch (error) {database.db.exec('ROLLBACK');throw error;}
    await assert.rejects(inspectHost(pin,row.id));
  }
  const saved=decrypt(one('SELECT settings_enc FROM plugins WHERE id=?',id).settings_enc);
  for(const [i,field] of fields.entries())
    assert.equal(saved[field.key],settings[['clientId','clientSecret','offlineAccess'][i]]);
  const application=[settings.clientSecret,settings.clientId,settings.offlineAccess];
  const instance=await isolatedInstance({id,manifest,source,dir,enabled:true,origin:'installed',services:[],logs:[],status:'active'},
    undefined,undefined,...application);
  const live=instance.services[0];
  try {
    const {service}=adapterService(id,manifest.name,isolatedPackage(dir,manifest,source),new AbortController().signal,
      settings.clientId,settings.clientSecret,settings.offlineAccess,
      async (_grants,url,_signal,verb,body,_cookies,_values,_stream,_upload,_check,headers)=>
        respond(new URL(url),verb,body,headers));
    assert.deepEqual(service.authMethods.map(m=>m.id),live.authMethods.map(m=>m.id));
    for (const [i,row] of rows.entries()){
      const current=get(row.id);
      for(const field of ['id','account_id','credentials_enc','binding_revision','user_id']) assert.equal(current[field],row[field]);
      const conn={id:row.id,methodId:current.method_id,account:{id:current.account_id},credentials:decrypt(current.credentials_enc),config:decrypt(current.config_enc)};
      assert.ok(connectionBindings.get(live)(conn));
      const auth=service.authMethods.find(m=>m.id===current.method_id);
      const oldConfig=cases[i][2];
      const input={...oldConfig};
      for (const option of pkg.declaration.optional) input[featureField(pkg.identity,option)]=oldConfig.allowWrites===true;
      const fresh=await login(auth,input);
      assert.equal(fresh.account.id,current.account_id??undefined);
      assert.equal(fresh.config.adapterOrigin,target);
      assert.equal(fresh.config.adapterBinding,conn.config.adapterBinding);
      const request=async (method,path,force=false)=>{
        const headers=new Headers({'x-http-method-override':'DELETE'});
        const result=await auth.authorize({url:new URL(path,target),method,headers},conn,{force});
        assert.equal(headers.has('x-http-method-override'),false);
        return {headers,credentials:result?.credentials};
      };
      await assert.rejects(request('GET','https://example.invalid/private'));
      const read=await request('GET','/restservices-parent/children/');
      assert.equal(read.headers.get('authorization'),'Bearer '+conn.credentials.accessToken);
      assert.equal(live.openapi(conn).servers[0].url,target+'/restservices-parent/');
      const write=request('POST','/restservices-parent/logbook/logmessage');
      if (oldConfig.allowWrites) {
        await write;
        await request('POST','/restservices-parent/booking/parent/children/first%2Csecond/productcredits/20260201');
      }
      else await assert.rejects(write);
      await assert.rejects(request('GET','https://other.ouderportaal.nl/restservices-parent/parent'));
      await assert.rejects(request('PUT','/auth-api/login'));
      const renewed=(await request('GET','/restservices-parent/parent',true)).credentials;
      assert.equal(renewed.refreshToken,'rotated');
      assert.deepEqual(renewed.deviceInfo,conn.credentials.deviceInfo);
    }
  } finally {await instance.dispose?.();}
  console.log('Verified '+rows.length+' '+id+' upgrade scenarios and fresh sign-ins');
} finally {database.db?.close();rmSync(root,{recursive:true,force:true,maxRetries:5});}
