'use strict';
const http=require('node:http'),https=require('node:https'),tls=require('node:tls'),net=require('node:net');
function normalizeProxy(value){const u=new URL(value);if(!['http:','https:'].includes(u.protocol))throw Error('Only HTTP/HTTPS proxies supported');return u.href.replace(/\/$/,'');}
class TunnelAgent extends https.Agent {
  constructor(proxyUrl, {timeoutMs=15000,...options}={}) {
    super({keepAlive:true,...options});
    this.proxy=new URL(normalizeProxy(proxyUrl));this.connectTimeout=timeoutMs;
  }
  createConnection(options,callback) {
    const host=String(options.host || options.hostname).replace(/^\[|\]$/g,'');
    const target=(net.isIP(host)===6?`[${host}]`:host)+':'+(options.port || 443);
    const headers={host:target};
    if(this.proxy.username || this.proxy.password) headers['proxy-authorization']='Basic '+Buffer.from(decodeURIComponent(this.proxy.username)+':'+decodeURIComponent(this.proxy.password)).toString('base64');
    const client=this.proxy.protocol==='https:'?https:http;
    let settled=false, secure;
    const done=(error,socket)=>{
      if(settled)return;settled=true;clearTimeout(deadline);
      if(error){connect.destroy();secure?.destroy();}
      callback(error,socket);
    };
    const connect=client.request({protocol:this.proxy.protocol,hostname:this.proxy.hostname.replace(/^\[|\]$/g,''),port:this.proxy.port || (this.proxy.protocol==='https:'?443:80),method:'CONNECT',path:target,headers,agent:false});
    const deadline=setTimeout(()=>done(new Error('代理连接超时。')),this.connectTimeout);deadline.unref?.();
    connect.once('error',error=>done(error));
    connect.once('response',response=>{response.resume();done(new Error(`代理拒绝隧道：HTTP ${response.statusCode}`));});
    connect.once('connect',(response,socket,head)=>{
      if(settled){socket.destroy();return;}
      if(response.statusCode!==200){socket.destroy();done(new Error(`代理拒绝隧道：HTTP ${response.statusCode}`));return;}
      if(head.length)socket.unshift(head);
      const {host:ignoredHost,hostname:ignoredHostname,port:ignoredPort,path:ignoredPath,...tlsOptions}=options;
      const onTlsError = error => done(error);
      secure = tls.connect({...tlsOptions,socket,servername:options.servername || (net.isIP(host)?undefined:host)});
      secure.once('error', onTlsError);
      secure.once('secureConnect', () => { secure.off('error', onTlsError); done(null, secure); });
    });
    connect.end();
    return undefined;
  }
}
function createCloudAgent(upstream,proxy={},options={}) {
  const { shouldBypass, ...agentOptions } = options;
  const url=new URL(upstream);
  if(url.protocol==='http:') return new http.Agent({keepAlive:true,...agentOptions});
  if(proxy.enabled===false || !proxy.url) return new https.Agent({keepAlive:true,...agentOptions});
  const bypassed = typeof shouldBypass === 'function'
    ? shouldBypass(url, proxy.bypass)
    : ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  if(bypassed) return new https.Agent({keepAlive:true,...agentOptions});
  return new TunnelAgent(proxy.url,agentOptions);
}

module.exports={TunnelAgent,createCloudAgent};
