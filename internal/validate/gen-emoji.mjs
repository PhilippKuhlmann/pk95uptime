// Writes emoji.txt: the emoji sequences with a joiner, selector or tag inside, one per line. A JavaScript
// engine can say whether a text is one (RGI_Emoji), but has no list, so this tries all combinations.
import { writeFileSync } from 'node:fs';
const re=new RegExp('^\\p{RGI_Emoji}$','v'); const ok=s=>re.test(s);
const Z='\u200d',V='\ufe0f', mods=['\u{1f3fb}','\u{1f3fc}','\u{1f3fd}','\u{1f3fe}','\u{1f3ff}'];
const out=new Set(); const add=s=>{ if(ok(s)){out.add(s);return true} return false};
const single=[],vs=[],mod=[];const em=/\p{Emoji}/u;
for(let c=0x23;c<0x1fb00;c++){ if(c>=0xd800&&c<0xe000)continue; const s=String.fromCodePoint(c); if(!em.test(s))continue;
  if(ok(s))single.push(s); if(add(s+V))vs.push(s+V); for(const m of mods) if(ok(s+m))mod.push(s+m); add(s+V+'\u20e3'); add(s+'\u20e3');}
const plain=[...single,...vs]; const all=[...plain,...mod]; const base=[...new Set([...all,...mod.map(m=>m)])];
console.log('single',single.length,'vs',vs.length,'mod',mod.length);
const two=[];
// part elements may be non-RGI on their own (e.g. without VS16): include every emoji character bare as well
const bare=[];for(let c=0xa9;c<0x1fb00;c++){const s=String.fromCodePoint(c);if((c<0xd800||c>0xdfff)&&em.test(s)&&!single.includes(s))bare.push(s)}
const A=[...all,...bare];
for(const a of A)for(const b of A){const s=a+Z+b;if(ok(s)){two.push([a,b]);out.add(s)}}
console.log('two',two.length);
const people=[...new Set([...two.map(t=>t[0]),...two.map(t=>t[1]),...mod, ...'👨👩👧👦👶🧑🧒👫👭👬'])].filter(x=>A.includes(x)||true);
const reps=['👨','👩','🧑','👧','👦','🧒','👨🏻','👩🏻','🧑🏻','👨🏼','👩🏼','🧑🏼','🚶','🏃','🧎','🚶🏻','👯','🤼','❤️','💋','♀️','♂️','➡️','⬅️','🐰','🫯','🤝'];
const mids=new Set(); for(const x of reps)for(const y of A)for(const z of reps)if(ok(x+Z+y+Z+z))mids.add(y);
console.log('mids',[...mids].join(' '),'people',people.length);
let three=0; for(const x of people)for(const y of mids)for(const z of people)if(add(x+Z+y+Z+z))three++;
const pairs=[]; for(const x of reps)for(const y of mids)for(const y2 of A)for(const z of reps)if(ok(x+Z+y+Z+y2+Z+z)&&!pairs.some(p=>p[0]===y&&p[1]===y2))pairs.push([y,y2]);
console.log('three',three,'pairs',pairs.map(p=>p.join('')).join(' '));
let four=0; for(const [y,y2] of pairs)for(const x of people)for(const z of people)if(add(x+Z+y+Z+y2+Z+z))four++;
let five=0; const yy=[...new Set(pairs.flat())]; for(const x of reps)for(const [y,y2] of pairs)for(const y3 of yy)for(const z of reps)if(ok([x,y,y2,y3,z].join(Z)))five++;
const tag=t=>'\u{1f3f4}'+[...t].map(c=>String.fromCodePoint(0xe0000+c.charCodeAt(0))).join('')+'\u{e007f}';
const al='abcdefghijklmnopqrstuvwxyz0123456789';let tags=0;
const cc=[];for(const a of al)for(const b of al)cc.push(a+b);
for(const c of ['gb','us','ca','de','fr','es'])for(const a of al)for(const b of al){add(tag(c+a+b))&&tags++;for(const d of al)add(tag(c+a+b+d))&&tags++}
console.log('four',four,'five',five,'tags',tags,'total',out.size);
// Only sequences with a character that a group name must not contain matter.
const list=[...out].filter(s=>/[\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(s)).sort();
writeFileSync(process.argv[2],list.join('\n')+'\n'); console.log('kept',list.length, process.versions.unicode);
