import { lookup } from "node:dns/promises";
import { request as requestHttp } from "node:http";
import { request as requestHttps } from "node:https";
import { isIP } from "node:net";
import type { JsonValue } from "../../sdk/index.ts";

export function isPublicAddress(address: string): boolean {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(ip) === 4) {
    const [a,b,c] = ip.split(".").map(Number);
    return a > 0 && a < 224 && a !== 10 && a !== 127 && !(a===169&&b===254) && !(a===172&&b>=16&&b<=31) &&
      !(a===192&&b===168) && !(a===100&&b>=64&&b<=127) && !(a===198&&(b===18||b===19)) &&
      !(a===192&&b===0) && !(a===198&&b===51&&c===100) && !(a===203&&b===0&&c===113);
  }
  if (isIP(ip) !== 6) return false;
  if (ip.includes(".")) return false;
  const head=parseInt(ip.split(":")[0]||"0",16);
  // Public global unicast only; excludes loopback, unspecified, local, mapped and transition ranges.
  return head>=0x2000&&head<=0x3fff&&!ip.startsWith("2001:db8:")&&!ip.startsWith("2001:0:")&&!ip.startsWith("2002:");
}
export interface HttpRequestOptions {
  url: string; method?: string; headers?: Record<string,string>; body?: string; json?: JsonValue;
}
export interface HttpResult { status: number; headers: Record<string,string>; data: JsonValue; }
export interface HttpOnceResult extends HttpResult { text: string; }

export async function checkedHttpUrl(raw: string, hosts: readonly string[], resolveAddresses = (host:string)=>lookup(host,{all:true})): Promise<{ url: URL; address: string; family: number }> {
  const url=new URL(raw);
  if (!['http:','https:'].includes(url.protocol)||url.username||url.password) throw new Error("仅允许无内嵌凭据的 HTTP(S) 地址");
  const hostname=url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hosts.some(host=>host.toLowerCase()===hostname)) throw new Error("域名未在节点包允许列表中："+hostname);
  const addresses=isIP(hostname)?[{address:hostname,family:isIP(hostname)}]:await resolveAddresses(hostname);
  if (!addresses.length||addresses.some(item=>!isPublicAddress(item.address))) throw new Error("禁止访问私网、回环或保留地址");
  return {url,...addresses[0]};
}

/** One validated and DNS-pinned exchange; credential owners decide how each redirect is handled. */
export async function httpRequestOnce(options: HttpRequestOptions, hosts: readonly string[], signal: AbortSignal): Promise<HttpOnceResult> {
    signal.throwIfAborted();const {url,address,family}=await checkedHttpUrl(options.url,hosts);
    const method=options.method??(options.json===undefined?'GET':'POST'),body=options.json===undefined?options.body:JSON.stringify(options.json);
    const headers={...options.headers,...(options.json===undefined?{}:{'content-type':'application/json'})};
    const response=await new Promise<{status:number;headers:Record<string,string>;body:string}>((resolve,reject)=>{
      const transport=url.protocol==='https:'?requestHttps:requestHttp;
      const req=transport(url,{method,headers,signal,lookup:(_host,options,callback)=>{
        if ((options as {all?:boolean}).all) (callback as unknown as (error:Error|null,addresses:Array<{address:string;family:number}>)=>void)(null,[{address,family}]);
        else callback(null,address,family);
      }},res=>{
        const chunks:Buffer[]=[];let size=0;res.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>8*1024*1024){req.destroy(new Error("HTTP 响应超过 8 MiB"));return;}chunks.push(chunk)});
        res.on('end',()=>resolve({status:res.statusCode??0,headers:Object.fromEntries(Object.entries(res.headers).flatMap(([key,value])=>value===undefined?[]:[[key,Array.isArray(value)?value.join(', '):value]])),body:Buffer.concat(chunks).toString('utf8')}));res.on('error',reject);
      });req.on('error',reject);if(body!==undefined)req.write(body);req.end();
    });
    let data:JsonValue=response.body;try{data=JSON.parse(response.body) as JsonValue}catch{}
    return {status:response.status,headers:response.headers,data,text:response.body};
}

/** DNS is resolved and pinned for the socket; redirects repeat the same origin/DNS policy. */
export async function httpFetch(options: HttpRequestOptions, hosts: readonly string[], signal: AbortSignal): Promise<HttpResult> {
  let current=options.url,method=options.method??(options.json===undefined?'GET':'POST'),body=options.json===undefined?options.body:JSON.stringify(options.json);
  let headers={...options.headers,...(options.json===undefined?{}:{'content-type':'application/json'})};
  for(let redirects=0;redirects<=5;redirects++){
    const response=await httpRequestOnce({url:current,method,headers,body},hosts,signal);
    const url=new URL(current);
    if(response.status>=300&&response.status<400&&response.headers.location){
      const next=new URL(response.headers.location,url);if(next.origin!==url.origin){headers=Object.fromEntries(Object.entries(headers).filter(([key])=>!['authorization','cookie','proxy-authorization'].includes(key.toLowerCase())));next.search='';}
      if(response.status===303||[301,302].includes(response.status)&&method==='POST'){method='GET';body=undefined;}current=next.href;continue;
    }
    return {status:response.status,headers:response.headers,data:response.data};
  }
  throw new Error("HTTP 重定向次数过多");
}
