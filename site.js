import {GLAZES,suggest,glazeCanvas} from "./glaze.js"
// Keep previously saved studio links working after adding the home page.
if (/^#(piece=|studio$|orders$|collection$)/.test(location.hash)) location.replace("studio.html"+location.search+location.hash)
const query=new URLSearchParams(location.search)
let lang=query.get('lang')
try{lang ||= JSON.parse(localStorage.getItem('wheel-clay-lang-v2'))}catch{}
lang ||= navigator.language.toLowerCase().startsWith('zh')?'zh':'en'
lang=lang==='en'?'en':'zh'
const words=[...document.querySelectorAll('[data-en]')]
for(const el of words)el.dataset.zh=el.textContent
const toggle=document.querySelector('#language')
const slides=[...document.querySelectorAll('.exhibit img')]
const label=document.querySelector('.label')
const menu=document.querySelector('#menu')
const examples=[...document.querySelectorAll('.samples h3')]
let current=0
function display(index){
 current=(index+examples.length)%examples.length
 const name=examples[current].textContent
 slides.forEach((slide,i)=>slide.classList.toggle('active',i===current))
 label.href=document.querySelectorAll('.samples a')[current].href
 label.querySelector('strong').textContent=name
 document.querySelector('.fraction span').textContent=String(current+1).padStart(2,'0')
 document.querySelector('.rail').style.setProperty('--step',current)
}
function translate(){
 const en=lang==='en'
 document.documentElement.lang=en?'en':'zh-CN'
 document.title='Wheel & Clay · '+(en?'AI pottery studio':'轮间陶艺')
 toggle.querySelector('span').textContent=en?'中文':'EN'
 toggle.setAttribute('aria-label',en?'切换到中文':'Switch to English')
 for(const el of words)el.textContent=el.dataset[lang]
 for(const logo of document.querySelectorAll('.wordmark'))logo.href='?lang='+lang
 for(const link of document.querySelectorAll('a[href^="studio.html"]')){
  const url=new URL(link.href)
  url.searchParams.set('lang',lang)
  link.href=url.href.slice(url.href.lastIndexOf('studio.html'))
 }
 document.querySelector('#prev').setAttribute('aria-label',en?'Previous glaze':'上一件')
 document.querySelector('#next').setAttribute('aria-label',en?'Next glaze':'下一件')
 menu.setAttribute('aria-label',en?'Menu':'菜单')
 document.querySelector('.scroll').setAttribute('aria-label',en?'Try a glaze':'在线试釉')
 display(current)
}
toggle.onclick=()=>{
 lang=lang==='en'?'zh':'en'
 try{localStorage.setItem('wheel-clay-lang-v2',JSON.stringify(lang))}catch{}
 history.replaceState(null,'','?lang='+lang+location.hash)
 translate()
 refreshLab()
}
document.querySelector('#prev').onclick=()=>display(current-1)
document.querySelector('#next').onclick=()=>display(current+1)
translate()

function setMenu(open){
 menu.setAttribute('aria-expanded',String(open))
 document.querySelector('header').classList.toggle('open',open)
}
menu.onclick=()=>setMenu(menu.getAttribute('aria-expanded')!=='true')
document.addEventListener('click',event=>{
 if(!menu.contains(event.target))setMenu(false)
})
document.addEventListener('keydown',event=>{
 if(event.key==='Escape' && menu.getAttribute('aria-expanded')==='true'){
  setMenu(false)
  menu.focus()
 }
})

// Horizontal swipes on the artwork change glazes. Leave vertical scrolling alone.
const exhibit=document.querySelector('.exhibit')
let touch
exhibit.addEventListener('touchstart',event=>{
 touch=event.touches.length===1?event.touches[0]:null
},{passive:true})
exhibit.addEventListener('touchend',event=>{
 if(!touch)return
 const end=event.changedTouches[0]
 const dx=end.clientX-touch.clientX
 const dy=end.clientY-touch.clientY
 if(Math.abs(dx)>45 && Math.abs(dx)>2*Math.abs(dy))display(current-Math.sign(dx))
 touch=null
},{passive:true})

// Project the procedural texture onto a fixed vase without requiring WebGL.
// This keeps the comparison available on phones and in embedded browsers.
function preview(canvas,texture){
 const ctx=canvas.getContext('2d'),width=canvas.width,height=canvas.height
 const pixels=texture.getContext('2d').getImageData(0,0,texture.width,texture.height).data
 const out=ctx.createImageData(width,height)
 const rim=53,center=width/2
 for(let row=0;row<height-15;row++){
  const v=Math.min(1,row/(height-25))
  const neck=rim-10*Math.sin(Math.min(v/.25,1)*Math.PI)-4*Math.min(v/.25,1)
  const r=neck+122*Math.pow(Math.sin(Math.PI*Math.max(0,v-.2)/.82),1.7)
  for(let col=Math.ceil(center-r);col<=center+r;col++){
   const u=(col-center)/r
   const z=Math.sqrt(Math.max(0,1-u*u))
   const y=row-z*9
   if(y<0||y>height-25)continue
   const ty=Math.min(texture.height-1,Math.floor(y*texture.height/(height-25)))
   const tx=Math.floor((.5+Math.asin(u)/(2*Math.PI))*texture.width)
   const src=4*(ty*texture.width+tx)
   const dest=4*((row+10)*width+col)
   const light=.57+.46*z-.2*u-.2*v**6
   const sheen=38*Math.exp(-((u+.47)**2)/.019)+18*(1-z)**5
   for(let c=0;c<3;c++)out.data[dest+c]=pixels[src+c]*light+sheen
   out.data[dest+3]=255
  }
 }
 ctx.putImageData(out,0,0)
 ctx.beginPath();ctx.ellipse(center,10,rim,9,0,0,2*Math.PI)
 ctx.fillStyle='#4a3022';ctx.fill()
 ctx.lineWidth=4;ctx.strokeStyle='#d2a463';ctx.stroke()
}

const input=document.querySelector('#description')
const ideas=[...document.querySelectorAll('.ideas button')]
const tiles=[...document.querySelectorAll('.pair button')]
const picked=document.querySelector('#picked')
const apply=document.querySelector('#apply')
const download=document.querySelector('#download')
const motifs=[['远山','Mountains'],['竹叶','Bamboo'],['海浪','Waves'],['花朵','Flowers'],['星月','Stars'],['几何','Circles']]
let recipes=[],textures=[],selection=0,preset=0,failed=false
function selectFinish(idx){
 selection=idx
 const en=lang==='en'
 tiles.forEach((btn,i)=>btn.setAttribute('aria-pressed',String(i===idx)))
 const {tone,pattern}=recipes[idx]
 picked.textContent=GLAZES[tone].name[+en]+' · '+motifs[pattern&7][+en]
 apply.href='studio.html?lang='+lang+'&finishId='+tone+'-'+pattern+'#studio'
}
function mix(){
 const next=suggest(input.value.trim())
 failed=next.length===0
 if(failed){
  picked.textContent=lang==='en'?'Try a color or motif. Preview unchanged.':'请试试颜色或纹样，预览未改变。'
  return
 }
 recipes=next
 textures=recipes.map(({pattern,tone})=>glazeCanvas(pattern,GLAZES[tone].color))
 tiles.forEach((btn,i)=>preview(btn.querySelector('canvas'),textures[i]))
 selectFinish(selection)
}
function refreshLab(){
 if(preset>=0)input.value=ideas[preset].textContent
 if(failed||!recipes.length||preset>=0)mix()
 else selectFinish(selection)
}
input.addEventListener('input',()=>{preset=-1})
ideas.forEach((btn,i)=>btn.onclick=()=>{preset=i;refreshLab()})
tiles.forEach((btn,i)=>btn.onclick=()=>{failed=false;selectFinish(i)})
document.querySelector('#mix').onsubmit=e=>{e.preventDefault();mix()}
download.onclick=()=>{
 const texture=textures[selection],recipe=recipes[selection]
 texture.toBlob(blob=>{
  if(!blob)return
  const link=document.createElement('a')
  link.href=URL.createObjectURL(blob)
  link.download='wheel-and-clay-'+recipe.tone+'-'+recipe.pattern+'.png'
  link.click()
  setTimeout(()=>URL.revokeObjectURL(link.href),10000)
 })
}
refreshLab()
