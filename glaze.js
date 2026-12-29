export const GLAZES=Object.freeze([
 {id:'jade',name:['翡翠青','Jade'],color:'#286e61',accent:'#aac8a0'},
 {id:'ivory',name:['暖象牙','Ivory'],color:'#ddd5bd',accent:'#ad9270'},
 {id:'cobalt',name:['深钴蓝','Cobalt'],color:'#233d73',accent:'#94b5ce'},
 {id:'iron',name:['铁锈红','Iron'],color:'#74351f',accent:'#d8a06a'},
 {id:'seafoam',name:['青瓷绿','Celadon'],color:'#9caf95',accent:'#e4dec1'},
 {id:'turquoise',name:['孔雀蓝','Turquoise'],color:'#176f81',accent:'#a4dfd6'},
 {id:'lagoon',name:['晴空蓝','Sky'],color:'#729aba',accent:'#e0e6df'},
 {id:'ink',name:['曜石黑','Obsidian'],color:'#232b31',accent:'#7b8993'},
 {id:'amethyst',name:['烟紫','Amethyst'],color:'#7e6b9b',accent:'#c5b3cd'},
 {id:'plum',name:['桑葚紫','Mulberry'],color:'#743c65',accent:'#c99ab2'},
 {id:'rose',name:['胭脂粉','Rose'],color:'#c89194',accent:'#f1d9c5'},
 {id:'coral',name:['珊瑚橘','Coral'],color:'#c9604c',accent:'#efbf8b'},
 {id:'saffron',name:['姜黄','Saffron'],color:'#d4aa49',accent:'#f0df9b'},
 {id:'ochre',name:['蜂蜜琥珀','Amber'],color:'#a56f34',accent:'#e1bd72'},
 {id:'olive',name:['苔藓绿','Moss'],color:'#68744a',accent:'#bdc69a'},
 {id:'slate',name:['雾岩灰','Slate'],color:'#89938d',accent:'#d8d7c6'},
].map(item=>Object.freeze({...item,name:Object.freeze(item.name)})));

// Two small supervised text classifiers. Each group supplies short bilingual
// examples of the same label. Character n-grams also work without Chinese tokenization.
const colors = [
 'jade teal emerald green|pine forest green|青绿 翡翠 墨绿 竹林 松林 碧绿 绿色',
 'warm white cream ivory snow|milky porcelain|象牙白 乳白 奶油 米白 白瓷 雪白',
 'cobalt navy deep blue|indigo ocean blue|深蓝 钴蓝 青花 靛蓝 靛青 青花瓷 蓝色 大海',
 'rust brown earth|burnt sienna clay|铁锈 棕红 红陶 赭石 泥土 褐色 咖啡',
 'pale green celadon mint|misty sage|薄荷 浅绿 青瓷 豆青 鼠尾草 雨后',
 'turquoise peacock blue|aqua tropical sea|孔雀蓝 湖蓝 海水 蓝绿 松石绿',
 'sky blue light blue air|clear sky|晴空 天蓝 水蓝 浅蓝 蓝天',
 'black charcoal midnight|ink night sky|漆黑 星空 夜空 黑色 墨色 水墨 午夜',
 'lavender pale purple violet|lilac haze|薰衣草 淡紫 烟紫 紫罗兰 香芋 紫色',
 'plum berry wine|dark purple|梅紫 桑葚 酒红 深紫 葡萄',
 'pink blush peach rose|soft sakura|桃粉 樱花 粉色 玫瑰 胭脂 桃花',
 'coral orange red|vermilion sunset|珊瑚 橘色 橙红 朱红 红色 落日 夕阳',
 'gold yellow lemon|saffron sunshine|金色 金黄 黄色 姜黄 柠檬 向日葵',
 'amber ochre honey|caramel desert|琥珀 沙漠 蜂蜜 焦糖 茶色',
 'moss green olive|earthy khaki|苔藓 橄榄绿 卡其 草地',
 'grey gray fog silver|stone cloud|灰色 银灰 雾灰 岩石 石头'
]
const motifs = [
 'misty mountain hills sunrise|peak peaks summit alpine|ridge valley horizon landscape|山水 远山 群山 山峰 日出 层峦 夕阳 云雾 雪山',
 'leaf leaves forest tree|bamboo grove after rain|枝叶 竹林 森林 竹子 竹叶 树林 柳叶 松林 草木 雨后',
 'ocean wave waves water ripple|river sea tide flowing|海浪 海水 波浪 大海 浪花 水波 涟漪 河流 海洋 湖泊',
 'flower bloom cherry blossom|鲜花 鲜花盛开 花卉|petal garden spring floral|花朵 花瓣 繁花 樱花 桃花 梅花 春天 花园 玫瑰 菊花',
 'stars moon night sky|cosmos galaxy space planet|星空 夜空 宇宙 星空 星星 月亮 月夜 银河 太空',
 'stripe line geometric grid|dots dot polka ring rings circular|circle arch modern minimal|几何 条纹 线条 波点 圆圈 格子 简约 极简'
]
function features(text) {
 const terms = new Map()
 for (const word of text.toLowerCase().match(/[a-z]+|[\u3400-\u9fff]+/g)||[]) {
  const latin = /^[a-z]/.test(word)
  for (let n=latin?3:1;n<=(latin?5:3);n++)
   for(let i=0;i+n<=word.length;i++)terms.set(word.slice(i,i+n),n)
  terms.set(word,latin?6:Math.min(word.length,4))
 }
 return terms
}
function fit(groups) {
 const docs=groups.flatMap((group,label)=>group.split('|').map(s=>({label,terms:features(s)})))
 const weights=new Map()
 for(const doc of docs)for(const key of doc.terms.keys())weights.set(key,new Float32Array(groups.length))
 function vector(terms) {
  const v=[...terms].filter(([key])=>weights.has(key))
  const norm=Math.hypot(...v.map(([,x])=>x))||1
  return v.map(([key,x])=>[weights.get(key),x/norm])
 }
 function scores(v){
  const logit=groups.map(()=>0)
  for(const [row,x] of v)for(let i=0;i<row.length;i++)logit[i]+=row[i]*x
  return logit
 }
 const data=docs.map(({label,terms})=>[label,vector(terms)])
 for(let epoch=0;epoch<28;epoch++)for(const [label,v] of data){
  const ex=scores(v).map(Math.exp), total=ex.reduce((a,b)=>a+b,0)
  for(const [row,x] of v)for(let i=0;i<row.length;i++)
    row[i]+=.55*x*((i===label?1:0)-ex[i]/total)
 }
 return prompt=>{
  const v=vector(features(prompt))
  if(!v.length)return null
  const s=scores(v)
  return s.indexOf(Math.max(...s))
 }
}
const colorModel=fit(colors), motifModel=fit(motifs)
// Prefer a named pigment over an implied color such as black in 'night sky'.
// Earlier, more specific phrases take priority over words like 'green'.
const pigments=[
 [4,/\b(?:pale green|mint|celadon|sage)\b|浅绿|青瓷|薄荷|豆青/i],
 [5,/\b(?:turquoise|peacock blue|aqua)\b|孔雀蓝|湖蓝|松石绿/i],
 [6,/\b(?:sky blue|light blue)\b|天蓝|水蓝|浅蓝/i],
 [9,/\b(?:plum|wine|dark purple)\b|梅紫|深紫|酒红/i],
 [14,/\b(?:moss|olive|khaki)\b|苔藓绿|橄榄绿|卡其/i],
 [0,/\b(?:green|jade|emerald|teal)\b|青绿|绿色|翡翠|墨绿/i],
 [1,/\b(?:white|ivory|cream)\b|象牙白|白色|乳白|奶油/i],
 [2,/\b(?:cobalt|navy|indigo|blue)\b|深蓝|钴蓝|靛蓝|青花|蓝色/i],
 [3,/\b(?:rust|brown|sienna)\b|铁锈|棕红|褐色|赭石/i],
 [7,/\b(?:black|charcoal)\b|黑色|漆黑|墨色/i],
 [8,/\b(?:purple|lavender|violet|lilac)\b|淡紫|紫色|烟紫|紫罗兰/i],
 [10,/\b(?:pink|blush|peach)\b|樱粉|粉色|桃粉|胭脂/i],
 [11,/\b(?:red|coral|orange|vermilion)\b|珊瑚|橘色|朱红|红色/i],
 [12,/\b(?:gold|golden|yellow|saffron)\b|金色|金黄|黄色|姜黄/i],
 [13,/\b(?:amber|ochre|honey|caramel)\b|琥珀|蜂蜜|焦糖/i],
 [15,/\b(?:grey|gray|silver)\b|灰色|银灰|雾灰/i]
]
export function suggest(prompt) {
 const tone=pigments.find(([,re])=>re.test(prompt))?.[0]??colorModel(prompt), motif=motifModel(prompt)
 if(tone===null && motif===null)return []
 let hash=7
 for(const c of prompt)hash=(Math.imul(31,hash)+c.codePointAt(0))>>>0
 const type=motif??hash%motifs.length
 return [0,1].map(i=>({tone:tone??[2,0,5,10,7,11][type],pattern:((hash%4095+1)<<4)|(i<<3)|type}))
}
export function validPattern(code){
 return Number.isInteger(code)&&code>0&&code<=65535&&(code&7)<motifs.length
}
// Only the color and pattern ID travel to the studio. Keep the text private.
export function parseGlaze(value){
 if(typeof value!=='string'||!/^\d{1,2}-\d{1,5}$/.test(value))return null
 const [tone,pattern]=value.split('-').map(Number)
 if(tone>=GLAZES.length||pattern<16||!validPattern(pattern))return null
 return {choices:[0,8].map(bit=>({tone,pattern:(pattern&~8)|bit})),selected:(pattern>>3)&1}
}
export function glazeCanvas(code,ink){
 const canvas=document.createElement('canvas'),w=canvas.width=1536,h=canvas.height=768
 const ctx=canvas.getContext('2d'), tau=2*Math.PI
 let seed=code
 const rand=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/4294967296)
 const light='#f8eed7',gold='#cc9041',inverse=!!(code&8),type=code&7
 const pigment=ink==='#ddd5bd'?'#8e704c':ink
 const base=inverse?pigment:light,paint=inverse?light:pigment
 ctx.fillStyle=base;ctx.fillRect(0,0,w,h)
 function circle(x,y,r,c){ctx.fillStyle=c;ctx.beginPath();ctx.arc(x,y,r,0,tau);ctx.fill()}
 function line(x,y,x2,y2,c,b=2){ctx.strokeStyle=c;ctx.lineWidth=b;ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(x2,y2);ctx.stroke()}
 function wrap(draw){for(const offset of [-w,0,w]){ctx.save();ctx.translate(offset,0);draw();ctx.restore()}}
 function leaf(x,y,angle,len,c){
  ctx.save();ctx.translate(x,y);ctx.rotate(angle);ctx.fillStyle=c;ctx.beginPath()
  ctx.moveTo(0,0);ctx.quadraticCurveTo(len*.45,-len*.32,len,0);ctx.quadraticCurveTo(len*.4,len*.18,0,0);ctx.fill();ctx.restore()
 }
 if(type===0||type===2){
  for(let i=0;i<3;i++)circle(300+i*512,205+rand()*50,54,inverse?gold:'#ce4c2d')
  for(let j=0;j<7;j++){
   const p=rand()*tau,q=rand()*tau
   ctx.beginPath();ctx.moveTo(0,h)
   for(let x=0;x<=w;x++){
    const a=tau*x/w
    const hill=type===0?Math.sin(a*5+p)*46+Math.sin(a*9+q)*20+Math.sin(a*18+p)*10+Math.sin(a*42+q)*4+Math.sin(a*119)*2+rand()*4:Math.sin(a*7+p)*36+Math.cos(a*14+p)*12
    ctx.lineTo(x,295+j*59+hill)
   }
   ctx.lineTo(w,h);ctx.fillStyle=paint;ctx.globalAlpha=.21+j*.094;ctx.fill()
   ctx.strokeStyle=j%3===1?gold:base;ctx.lineWidth=j%3===1?4:2;ctx.stroke()
  }
 }else if(type===1||type===3){
  for(let i=0;i<9;i++){
   const x=i*w/9,dir=i%2?1:-1
   const top=115+rand()*290
   wrap(()=>line(x,h,x+dir*120,top,paint,4))
   for(let j=0;j<8;j++){
    const t=j/8,a=x+120*t*dir,y=h+(top-h)*t,s=j%2?1:-1
    wrap(()=>{line(a,y,a+s*72,y-85,paint,2)
     if(type===1){
      for(let k=0;k<4;k++)leaf(a+s*k*18,y-k*21,-1.6+s*(k%2?.12:1.17),90,k===2?gold:paint)
     }else{
      for(let k=0;k<6;k++)leaf(a+s*72,y-85,tau*k/6,36,paint)
      circle(a+s*72,y-85,8,gold)
     }
    })
   }
  }
 }else if(type===4){
  for(let i=0;i<560;i++){
   const x=rand()*w,y=rand()*h,r=1+rand()**5*8
   wrap(()=>{circle(x,y,r,paint);if(r>7){line(x-17,y,x+17,y,gold);line(x,y-20,x,y+20,gold)}})
  }
  for(let i=0;i<3;i++){circle(i*512+280,300,80,gold);circle(i*512+310,282,70,base)}
 }else{
  for(let j=0;j<7;j++)for(let i=0;i<16;i++){
   const x=96*i+(j%2)*48,y=96*j+96
   wrap(()=>{circle(x,y,43,paint);circle(x,y,36,base);circle(x,y,16,(i+j)%3?paint:gold)})
  }
 }
 ctx.globalAlpha=1
 for(let i=0;i<21000;i++){ctx.globalAlpha=rand()*.22;circle(rand()*w,rand()*h,.35+rand()**6*1.8,rand()<.5?'#260f08':'#fff')}
 ctx.globalAlpha=1
 for(const y of [25,38,h-37])line(0,y,w,y,gold,y===25?8:3)
 return canvas
}
