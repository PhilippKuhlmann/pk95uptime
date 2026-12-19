// Random inputs for every request body, with what version 1.8 (UPTIME_NODE) says to each of them, as one
// JSON object per line. Called by TestValidation with the number of inputs and a seed.
import { pathToFileURL } from 'node:url';
const s=await import(pathToFileURL(`${process.env.UPTIME_NODE}/server/schemas.ts`).href);
let seed=Number(process.argv[3]); const rnd=()=>{seed=(seed*48271)%2147483647;return seed/2147483647}; const pick=<T,>(a:T[]):T=>a[Math.floor(rnd()*a.length)] as T;
const long=(n:number)=>'x'.repeat(n);
const junk:any[]=[null,true,false,0,-1,1.5,'', '  ','x',[],{},['a'],{a:1},1e300,9007199254740993,long(70),long(3000),'😀'.repeat(51),'a\nb','\u0000','\u200b','\u00a0x\ufeff'];
const DEL=Symbol();
const hosts=['example.com','192.0.2.1','2001:db8::1','-x','_dmarc.example.com','a b',long(254),' example.com ','exa_mple','münchen.example','[2001:db8::1]','::ffff:192.0.2.1','example.com.','a..b','1.2.3','fe80::1%en0'];
const urls=['https://example.com','http://192.0.2.1:8080/a?b#c','ftp://example.com','example.com','https://','http://[2001:db8::1]/','https://user:pw@example.com',' https://example.com ','https://ex ample.com','http:example.com','http://1','https://münchen.example','https://example.com:99999','HTTPS://EXAMPLE.COM','https://a_b.example','https://%41.example','https://example.com/\u0000'];
const acc=['200-299','200','200-299,301','','abc','299-200','99','600','200-','200, 204',' 200-399 ','200,,301','1000','100-599','200-299,'];
const res=['','192.0.2.1','192.0.2.1:53','[2001:db8::1]:53','2001:db8::1','192.0.2.1:99999','x','[::1]','[192.0.2.1]:53','192.0.2.1:0','999.1.1.1:53'];
const names=['Büro','','  ','a\u200db','👩‍💻','👨‍👩‍👧‍👦 Familie','❤️','❤','a\ufe0f','\u0301','\u2800','1️⃣','🏴󠁧󠁢󠁥󠁮󠁧󠁿','🇩🇪','🏳️‍🌈','👁️‍🗨️','x\u2028y','\u3164','\u00ad','🧑🏻‍🤝‍🧑🏿','👩🏽‍❤️‍💋‍👨🏿','🏃🏻‍♀️‍➡️',long(60),long(61),'😀'.repeat(30),'😀'.repeat(31),'a\tb','\u202eabc','0️','👩‍','\u034f','\u115f','🫯🏻','e\u0301','\ufeffx'];
const slugs=['homelab','Home-Lab','a--b','-a','a-','İ','ÄB','a b','',long(60),long(61),'ABC','K','a1-b2'];
const nums=[0,1,5,10,19,20,21,60,61,86400,86401,365,366,3600,65535,65536,-1,-0,1.5,1e21,1e16,9007199254740992,0.1];
const hooks=['https://discord.com/api/webhooks/1/x','https://discordapp.com/api/webhooks/1/x','https://hooks.slack.com/services/x','https://hooks.slack.com/','https://discord.com:443/api/webhooks/1/x','https://discord.com@evil.example/api/webhooks/1/x','https://u@discord.com/api/webhooks/1/x','HTTPS://Discord.com/api/webhooks/1/x','x','','https://discord.com/api/webhooks/../webhooks/1/x'];
const v=(good:any[],p=0.12)=>rnd()<p?(rnd()<0.3?DEL:pick(junk)):pick(good);
const obj=(o:Record<string,any>)=>{const r:any={};for(const k of Object.keys(o))if(o[k]!==DEL)r[k]=o[k];if(rnd()<0.1)r.extra=1;return r};
const b=()=>v([true,false],0.06);
const mon=():any=>{const t=pick(['http','tcp','ping','dns','push','certificate','x']);const h=()=>v(hosts);const p=()=>v([80,443,...nums]);const w=()=>v([14,...nums]);
 if(rnd()<0.04)return pick(junk);
 const o:any={type:rnd()<0.04?pick(junk):t};
 if(t==='http')Object.assign(o,{url:v(urls),method:v(['GET','HEAD','POST','get']),acceptedStatus:v(acc),keyword:v(['','ok',' ok ',DEL]),keywordInverted:v([true,false,DEL]),followRedirects:b(),ignoreTlsErrors:b(),certWarnDays:w()});
 if(t==='tcp')Object.assign(o,{host:h(),port:p()}); if(t==='ping')Object.assign(o,{host:h()});
 if(t==='dns')Object.assign(o,{host:h(),recordType:v(['A','AAAA','TXT','MX','CNAME','NS','SOA']),expected:v(['',DEL,'x']),resolver:v([DEL,...res])});
 if(t==='push')Object.assign(o,{graceSeconds:w()}); if(t==='certificate')Object.assign(o,{host:h(),port:p(),warnDays:w()}); return obj(o)};
const chan=():any=>{const t=pick(['telegram','discord','slack','email','x']);if(rnd()<0.04)return pick(junk);const o:any={type:t};
 if(t==='telegram')Object.assign(o,{botToken:v([DEL,'','1:abc',long(201)]),chatId:v(['1','','-100',long(101)])});
 if(t==='discord'||t==='slack')Object.assign(o,{webhookUrl:v([DEL,...hooks])});
 if(t==='email')Object.assign(o,{host:v(hosts),port:v([25,587,...nums]),secure:b(),username:v([DEL,'','u']),password:v([DEL,'',' p ',long(501)]),from:v(['a@b.example','ab','a\nb@c','  a  ']),to:v(['a@b.example','',' x@y '])}); return obj(o)};
const gens:Record<string,()=>any>={
 monitor:()=>obj({name:v(['A','',' A ',long(101)]),intervalSeconds:v([60,...nums]),timeoutSeconds:v([10,...nums]),retries:v([1,...nums]),retryIntervalSeconds:v([30,...nums]),config:mon(),channelIds:v([[],['a'],['a',long(65),1],Array(101).fill('a'),Array(101).fill(1),[null]]),group:v([DEL,...names])}),
 rename:()=>obj({from:v(names),to:v(names)}), test:()=>obj({timeoutSeconds:v([10,...nums]),config:mon()}),
 channel:()=>obj({name:v(['A','',long(101)]),enabled:b(),defaultForNewMonitors:b(),config:chan()}),
 chats:()=>obj({botToken:v([DEL,'',' 1:a ',long(201)]),channelId:v([DEL,'','x',long(65)])}),
 page:()=>obj({slug:v(slugs),enabled:b(),range:v(['24h','7d','30d','90d','1h']),title:v(['T','',' T ',long(101)]),description:v(['','d',long(501)]),monitors:v([[],[obj({monitorId:v(['a',long(65)]),publicName:v(['n','',long(101)]),group:v(['','g',long(101)])}),pick(junk)],Array(501).fill({monitorId:'a',publicName:'b',group:''})])}),
 setup:()=>obj({setupToken:v(['t','',long(201)]),username:v(['admin','',' a ',long(65)]),password:v(['1234567890','123456789',long(1025),'😀'.repeat(5)])}),
 login:()=>obj({username:v(['admin','',' a ',long(65)]),password:v(['x','',long(1025)]),remember:v([true,false,DEL])}),
 password:()=>obj({currentPassword:v(['x','',long(1025)]),newPassword:v(['1234567890','1',long(1025)])}),
};
const schemas:any={monitor:s.monitorInputSchema,rename:s.groupRenameSchema,test:s.monitorTestSchema,channel:s.channelInputSchema,chats:s.telegramChatsSchema,page:s.statusPageSchema,setup:s.setupSchema,login:s.loginSchema,password:s.passwordChangeSchema};
const lines:string[]=[];
for(let i=0;i<Number(process.argv[2]);i++){const k=pick(Object.keys(gens));let body=rnd()<0.01?pick(junk):gens[k]!();
 let raw=JSON.stringify(body);if(rnd()<0.01)raw=raw.replace(/:\d+(?=[,}])/,':1e999');body=JSON.parse(raw);
 const r=schemas[k].safeParse(body);lines.push(JSON.stringify({k,raw,fields:r.success?null:s.issuesToFields(r.error),data:r.success?r.data:null}));}
process.stdout.write(lines.join('\n')+'\n');
