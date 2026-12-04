import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
const env=process.env;
const allowed=new Set(['creator.follow.created','creator.subscription.activated','creator.subscription.renewed','creator.subscription.deactivated','creator.subscription.cancel_at_period_end_changed','creator.payment.succeeded','creator.refund.created','creator.message.received']);
const rnd=()=>crypto.randomBytes(32).toString('base64url');
const hash=x=>crypto.createHash('sha256').update(x).digest();
const equal=(a,b)=>crypto.timingSafeEqual(hash(a),hash(b));
const csrfKey=crypto.randomBytes(32);
function formToken(path,now=Date.now()){
 const expiry=String(now+15*60*1000);
 return expiry+'.'+crypto.createHmac('sha256',csrfKey).update(path+'|'+expiry).digest('hex');
}
function validFormToken(path,token,now=Date.now()){
 if(typeof token!=='string'||!/^\d{13}\.[a-f0-9]{64}$/.test(token))return false;
 const [expiry,mac]=token.split('.');
 if(Number(expiry)<now||Number(expiry)>now+15*60*1000)return false;
 return equal(mac,crypto.createHmac('sha256',csrfKey).update(path+'|'+expiry).digest('hex'));
}
function validFormOrigin(origin,base){return origin===base||origin==='null'||origin===undefined;}
function verify(body,header,secret,now=Math.floor(Date.now()/1000)){
 if(!secret||typeof header!=='string')return false;
 let t, key, macs=[];
 for(const part of header.split(',')){const i=part.indexOf('=');let v=part.trim();if(i>=0){key=part.slice(0,i).trim();v=part.slice(i+1).trim();}
 if(key==='t'){if(t!==undefined||i<0)return false;t=v;}else if(key==='v0'&&/^[a-fA-F0-9]{64}$/.test(v))macs.push(v);}
 if(!t||!/^\d+$/.test(t)||Math.abs(now-Number(t))>300)return false;
 const expected=crypto.createHmac('sha256',secret).update(t+'.').update(body).digest();
 return macs.some(m=>crypto.timingSafeEqual(Buffer.from(m,'hex'),expected));
}
function signed(body,secret,t=Math.floor(Date.now()/1000)){return 't='+t+',v0='+crypto.createHmac('sha256',secret).update(t+'.').update(body).digest('hex');}
function summary(e){if(!e||!allowed.has(e.type)||typeof e.id!=='string'||!e.id||e.id.length>256)return null;
 const synthetic=JSON.stringify(e.data??{}).includes('"TEST-');
 return {event_type:e.type,count:1,synthetic};}
function target(){try{const u=new URL(env.PABBLY_WEBHOOK_URL);if(u.protocol==='https:'&&!u.username&&!u.password&&['connect.pabbly.com','connect.pabbly.com'].includes(u.hostname)&&!u.port)return u;}catch{}return null;}
function selftest(){
 const b=Buffer.from('{"id":"test","type":"creator.follow.created","data":{"name":"private","id":"TEST-123"}}');
 const t=1700000000,s='fixture-only',h=signed(b,s,t);
 assert(verify(b,h,s,t));assert(!verify(b,h,'wrong',t));assert(!verify(Buffer.concat([b,Buffer.from(' ')]),h,s,t));assert(!verify(b,h,s,t+301));assert(!verify(b,'',s,t));assert(verify(b,'t='+t+',v0='+'0'.repeat(64)+','+h.split('v0=')[1],s,t));assert(!verify(b,h+',t='+t,s,t));assert.deepEqual(summary(JSON.parse(b)),{event_type:'creator.follow.created',count:1,synthetic:true});assert.equal(summary({type:'unknown',id:'x'}),null);const now=1700000000000,ft=formToken('/oauth/connect',now);
 assert(validFormToken('/oauth/connect',ft,now));
 assert(!validFormToken('/test/pabbly',ft,now));
 assert(!validFormToken('/oauth/connect',ft,now+901000));
 assert(!validFormToken('/oauth/connect','',now));
 assert(!validFormToken('/oauth/connect',ft.slice(0,-1)+'z',now));
 assert(validFormOrigin('null','https://example.com'));
 assert(validFormOrigin(undefined,'https://example.com'));
 assert(validFormOrigin('https://example.com','https://example.com'));
 assert(!validFormOrigin('https://foreign.example','https://example.com'));
 const launch=oauthLaunch(new URL('https://auth.fanvue.com/oauth2/auth?state=fixture&client_id=test'),'fixture','testNonce');
 assert(launch.headers['Content-Security-Policy'].includes("script-src 'nonce-testNonce'"));
 assert(launch.headers['Content-Security-Policy'].includes("form-action 'none'"));
 assert(launch.headers['Set-Cookie'].includes('HttpOnly; SameSite=Lax'));
 assert(launch.html.includes('window.location.replace'));
 assert(launch.html.includes('state=fixture&amp;client_id=test'));
 assert.throws(()=>oauthLaunch(new URL('https://example.com/oauth2/auth'),'fixture'));
 console.log('24 self-tests passed: webhook signatures, sanitization, CSRF, OAuth navigation');
}

const counters={verified:0,rejected:0,forwarded:0,duplicates:0,failed:0,ignored:0};
const recent=[],seen=new Map(),pending=new Set(),states=new Map();
let consent='Not checked since start',lastTest='Not run';
const base=(env.RENDER_EXTERNAL_URL||env.PUBLIC_URL||'').replace(/\/$/,'');
const callback=env.FANVUE_REDIRECT_URI||base+'/oauth/callback';
const oauthReady=()=>Boolean(env.FANVUE_CLIENT_ID&&env.FANVUE_CLIENT_SECRET&&base.startsWith('https://')&&callback===base+'/oauth/callback');
const log=(status,type='')=>{recent.unshift({time:new Date().toISOString(),status,type});recent.splice(30);console.log(JSON.stringify({status,type}));};
function send(res,status,obj){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'});res.end(JSON.stringify(obj));}
function redirect(res,url,headers={}){res.writeHead(303,{Location:url,'Cache-Control':'no-store','Referrer-Policy':'no-referrer',...headers});res.end();}
function admin(req,res){if(!env.ADMIN_PASSWORD||env.ADMIN_PASSWORD.length<20){send(res,503,{error:'Set ADMIN_PASSWORD (20+ random characters) in Render first.'});return false;}
 const expected='Basic '+Buffer.from('admin:'+env.ADMIN_PASSWORD).toString('base64');
 if(!equal(req.headers.authorization||'',expected)){res.writeHead(401,{'WWW-Authenticate':'Basic realm="Webhook Bridge"','Cache-Control':'no-store'});res.end('Authentication required');return false;}return true;}
async function read(req){let n=0,chunks=[];for await(const c of req){n+=c.length;if(n>1024*1024)throw Error('size');chunks.push(c);}return Buffer.concat(chunks);}
async function forward(payload){const u=target();if(!u)throw Error('unconfigured');const r=await fetch(u,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),redirect:'error',signal:AbortSignal.timeout(8000)});await r.body?.cancel();if(!r.ok)throw Error('downstream');}
const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function oauthLaunch(auth,state,nonce=rnd()){
 if(auth.origin!=='https://auth.fanvue.com'||auth.pathname!=='/oauth2/auth')throw Error('invalid_oauth_destination');
 const policy="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-"+nonce+"'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";
 const html='<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Connect with Fanvue</title><style>body{margin:0;background:#f4f6fa;color:#14213a;font:16px system-ui}main{max-width:480px;margin:12vh auto;padding:28px;background:white;border:1px solid #dce3ee;border-radius:16px}a{display:inline-block;background:#2546b9;color:white;text-decoration:none;padding:14px 20px;border-radius:9px;font-weight:600}p{line-height:1.6}</style><main><h1>Connect with Fanvue</h1><p>Opening the official Fanvue authorization page. If it does not open automatically, use the button below.</p><a id="continue" href="'+esc(auth.toString())+'" rel="noreferrer">Continue to Fanvue</a><p><a href="/">Back to dashboard</a></p></main><script nonce="'+nonce+'">window.location.replace(document.getElementById("continue").href);</script></html>';
 return {headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Content-Security-Policy':policy,'Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','Set-Cookie':'fv_state='+state+'; Max-Age=600; Path=/oauth/callback; Secure; HttpOnly; SameSite=Lax'},html};
}
function page(res){const hidden=path=>'<input type="hidden" name="csrf" value="'+formToken(path)+'">';const ready=Boolean(env.FANVUE_WEBHOOK_SECRET),pab=Boolean(target()),live=env.ENABLE_LIVE_FORWARDING==='true';
 const items=[['Signing secret',ready?'Configured':'Missing'],['Pabbly HTTPS endpoint',pab?'Configured':'Missing'],['OAuth credentials',oauthReady()?'Configured':'Missing'],['OAuth consent',consent],['Live forwarding',live?'Enabled':'Disabled (safe default)'],['Pabbly synthetic test',lastTest]];
 const html='<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Webhook Bridge</title><style>body{margin:0;background:#f4f6fa;font:16px system-ui;color:#14213a}main{max-width:950px;margin:48px auto;padding:0 20px}h1{font-size:32px;margin-bottom:5px}p{color:#526179;line-height:1.6}.card{background:white;border:1px solid #dce3ee;border-radius:16px;padding:24px;margin:18px 0}dl{display:grid;grid-template-columns:1fr 1fr;gap:12px}dt,dd{margin:0}dd{font-weight:600;overflow-wrap:anywhere}code{display:block;background:#eef2f8;padding:12px;border-radius:8px;overflow-wrap:anywhere}button{border:0;background:#2546b9;color:white;font-weight:600;padding:12px 18px;border-radius:9px;cursor:pointer;margin:6px 8px 6px 0}table{width:100%;text-align:left;border-collapse:collapse}td,th{padding:9px;border-bottom:1px solid #e4e9f2;overflow-wrap:anywhere}small{color:#536179}</style><main><h1>Fanvue Webhook Bridge</h1><p>Private integration · verified event summaries · no fan identities or messages stored.</p><section class="card"><h2>Connection status</h2><dl>'+items.map(([k,v])=>'<dt>'+esc(k)+'</dt><dd>'+esc(v)+'</dd>').join('')+'</dl><form method="post" action="/oauth/connect">'+hidden('/oauth/connect')+'<button>Connect with Fanvue</button></form><form method="post" action="/test/pabbly">'+hidden('/test/pabbly')+'<button>Send synthetic Pabbly test</button></form><p>Refresh this page after an event. Counters reset on restart.</p></section><section class="card"><h2>Endpoint configuration</h2><p>OAuth redirect URI</p><code>'+esc(callback)+'</code><p>Webhook destination</p><code>'+esc(base+'/webhooks/fanvue')+'</code><p>Set credentials in Render Environment, never here or in GitHub. Keep live forwarding disabled until the synthetic test passes and your reporting use is approved.</p></section><section class="card"><h2>Session metrics</h2><dl>'+Object.entries(counters).map(([k,v])=>'<dt>'+esc(k)+'</dt><dd>'+v+'</dd>').join('')+'</dl><h3>Recent delivery results</h3><table><thead><tr><th>UTC time</th><th>Result</th><th>Event</th></tr></thead><tbody>'+recent.map(x=>'<tr><td>'+esc(x.time)+'</td><td>'+esc(x.status)+'</td><td>'+esc(x.type)+'</td></tr>').join('')+'</tbody></table><p><small>In-memory duplicate protection only; use a persistent store before production. No API tokens retained. No direct advertising integrations.</small></p></section></main></html>';
 res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",'Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'});res.end(html);}
if(process.argv.includes('--self-test')){selftest();process.exit(0);}
selftest();
const server=http.createServer(async(req,res)=>{
 try{const u=new URL(req.url,'http://local');const p=u.pathname;
 if(p==='/health'&&req.method==='GET')return send(res,200,{status:'ok',self_tests:'passed'});
 if(p==='/webhooks/fanvue'&&req.method==='POST'){
  let body;try{body=await read(req);}catch{return send(res,413,{error:'too_large'});}
  let e;try{e=JSON.parse(body);}catch{return send(res,400,{error:'invalid_json'});}
  if(e?.type==='fanvue.webhook.verification'&&!req.headers['x-fanvue-signature'])return send(res,200,{accepted:false,verification:true});
  if(!env.FANVUE_WEBHOOK_SECRET)return send(res,503,{error:'not_configured'});
  if(!verify(body,req.headers['x-fanvue-signature'],env.FANVUE_WEBHOOK_SECRET)){counters.rejected++;return send(res,401,{error:'invalid_signature'});}
  counters.verified++;
  const payload=summary(e);if(!payload){counters.ignored++;return send(res,200,{accepted:false});}
  if(env.ENABLE_LIVE_FORWARDING!=='true'&&!payload.synthetic){counters.ignored++;log('verified_not_forwarded',payload.event_type);return send(res,200,{accepted:true,forwarded:false});}
  const k=hash(e.type+'|'+e.id).toString('hex');
  if(seen.has(k)){counters.duplicates++;return send(res,200,{duplicate:true});}
  if(pending.has(k))return send(res,503,{error:'in_progress'});
  pending.add(k);
  try{await forward(payload);seen.set(k,Date.now());counters.forwarded++;log('forwarded',payload.event_type);return send(res,200,{accepted:true});}
  catch{counters.failed++;log('forward_failed',payload.event_type);return send(res,503,{error:'downstream_unavailable'});}finally{pending.delete(k);}
 }
 if(p==='/oauth/callback'&&req.method==='GET'){
  const st=u.searchParams.get('state'), cookie=(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith('fv_state='))?.slice(9);
  const session=states.get(st);if(!session||!cookie||!equal(cookie,st)||session.expires<Date.now())return send(res,400,{error:'invalid_oauth_state'});
  states.delete(st);res.setHeader('Set-Cookie','fv_state=; Max-Age=0; Path=/oauth/callback; Secure; HttpOnly; SameSite=Lax');
  const code=u.searchParams.get('code');if(!code){consent='Denied or canceled';return redirect(res,'/');}
  const r=await fetch('https://auth.fanvue.com/oauth2/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded',Authorization:'Basic '+Buffer.from(env.FANVUE_CLIENT_ID+':'+env.FANVUE_CLIENT_SECRET).toString('base64')},body:new URLSearchParams({grant_type:'authorization_code',code,redirect_uri:callback,code_verifier:session.verifier}),signal:AbortSignal.timeout(12000),redirect:'error'});
  if(!r.ok){consent='Token exchange failed (HTTP '+r.status+')';await r.body?.cancel();return redirect(res,'/');}
  const tokens=await r.json();const scopes=String(tokens.scope||'').split(' ');consent=tokens.access_token&&scopes.includes('read:creator')?'Consent successful (creator scope granted)':'Check granted permissions';return redirect(res,'/');
 }
 if(!['/','/oauth/connect','/test/pabbly'].includes(p))return send(res,404,{error:'not_found'});
 if(!admin(req,res))return;
 if(req.method==='POST'){
  if(!validFormOrigin(req.headers.origin,base))return send(res,403,{error:'origin_mismatch'});
  if(!String(req.headers['content-type']||'').startsWith('application/x-www-form-urlencoded'))return send(res,415,{error:'invalid_form_type'});
  let data;try{data=new URLSearchParams((await read(req)).toString('utf8'));}catch{return send(res,413,{error:'too_large'});}
  if(!validFormToken(p,data.get('csrf')))return send(res,403,{error:'invalid_form_token',message:'Return to the dashboard, refresh it and try again.'});
 }
 if(p==='/'&&req.method==='GET')return page(res);
 if(p==='/oauth/connect'&&req.method==='POST'){
  if(!oauthReady())return send(res,503,{error:'oauth_not_configured'});
  if(states.size>=100)return send(res,429,{error:'too_many_attempts'});
  const state=rnd(),verifier=rnd();states.set(state,{verifier,expires:Date.now()+600000});
  const auth=new URL('https://auth.fanvue.com/oauth2/auth');auth.search=new URLSearchParams({client_id:env.FANVUE_CLIENT_ID,redirect_uri:callback,response_type:'code',scope:'openid offline_access offline read:self read:creator'+(env.ENABLE_CHAT_SCOPE==='true'?' read:chat':''),state,code_challenge:hash(verifier).toString('base64url'),code_challenge_method:'S256'}).toString();
  const launch=oauthLaunch(auth,state);res.writeHead(200,launch.headers);return res.end(launch.html);
 }
 if(p==='/test/pabbly'&&req.method==='POST'){try{await forward({event_type:'bridge.test',count:1,synthetic:true});lastTest='Passed';log('synthetic_test_forwarded');}catch{lastTest='Failed or not configured';log('synthetic_test_failed');}return redirect(res,'/');}
 return send(res,405,{error:'method_not_allowed'});
 }catch{if(!res.headersSent)send(res,500,{error:'internal_error'});else res.end();}
});
setInterval(()=>{const now=Date.now();for(const [k,v] of states)if(v.expires<now)states.delete(k);for(const [k,v] of seen)if(now-v>7*86400000||seen.size>50000)seen.delete(k);},60000).unref();
server.requestTimeout=15000;server.headersTimeout=10000;server.listen(Number(env.PORT||3000),'0.0.0.0',()=>console.log('Webhook bridge listening'));
