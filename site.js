import {stories} from "./stories.js"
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

// A stable fragment opens each example directly and works with browser Back.
const byId=id=>document.getElementById(id)
const grid=byId('story-grid'),reader=byId('reader'),turn=byId('turn'),orbit=byId('orbit')
const options=[...reader.querySelectorAll('.options button')]
const art=(s,b)=>'assets/story-'+s.id+'-'+b+'.webp'
const local=pair=>pair[lang==='en'?1:0]
let activeStory,selectedBase,model,request=0
function fillGrid(){
 grid.replaceChildren(...stories.map((s,i)=>{
  const a=document.createElement('a')
  a.href='#story-'+s.id
  a.innerHTML='<div class="cover"><img loading="lazy" width="744" height="808" alt=""><span></span></div><div class="caption"><small></small><h3></h3><svg class="icon"><use href="#up"/></svg></div>'
  a.querySelector('img').src=art(s,s.base)
  a.querySelector('.cover span').textContent='0'+(i+1)
  a.querySelector('small').textContent=local(s.theme)
  a.querySelector('h3').textContent=local(s.title)
  return a
 }))
}
function updateStoryArt(){
 const s=activeStory
 const cover=byId('chosen-art')
 cover.src=art(s,selectedBase)
 cover.alt=local(s.title)+' · '+options[selectedBase].innerText
 byId('remix').href='studio.html?story='+s.id+'&base='+selectedBase+'&lang='+lang+'#studio'
 options.forEach((button,i)=>{
  button.querySelector('img').src=art(s,i)
  button.setAttribute('aria-pressed',String(i===selectedBase))
 })
 if(model)model.update(suggest(s.prompt)[selectedBase])
}
function stopModel(){
 request++
 model?.dispose()
 model=null
 orbit.hidden=true
 byId('chosen-art').hidden=false
 turn.disabled=false
 turn.textContent=local(['旋转 3D 作品','Turn in 3D'])
 byId('model-status').textContent=''
}
function fillReader(){
 const s=activeStory
 byId('story-category').textContent=local(['官方示例','Studio example'])+'  /  '+local(s.theme)
 for(const part of ['title','intro','shape','choice','idea'])byId('story-'+part).textContent=local(s[part])
 byId('story-words').textContent=s.prompt
 byId('reader-lang').textContent=lang==='zh'?'English':'中文'
 byId('close-reader').setAttribute('aria-label',local(['关闭','Close']))
 stopModel()
 updateStoryArt()
}
function routeStory(){
 if(location.hash!=='#share-story' && mailDialog.open)mailDialog.close()
 const s=stories.find(item=>location.hash==='#story-'+item.id)
 if(!s){
  if(reader.open){reader.close();stopModel()}
  activeStory=null
  if(location.hash==='#share-story')openMailDialog()
  return
 }
 activeStory=s
 selectedBase=s.base
 fillReader()
 if(!reader.open)reader.showModal()
 reader.scrollTop=0
}
function closeReader(){
 history.replaceState(null,'','#stories')
 routeStory()
 byId('stories').scrollIntoView({behavior:'instant'})
}
byId('close-reader').onclick=closeReader
reader.oncancel=e=>{e.preventDefault();closeReader()}
reader.onclick=e=>{if(e.target===reader)closeReader()}
byId('next-study').onclick=()=>{
 const next=stories[(stories.indexOf(activeStory)+1)%stories.length]
 history.replaceState(null,'','#story-'+next.id)
 routeStory()
}
byId('reader-lang').onclick=()=>toggle.click()
toggle.addEventListener('click',()=>{
 fillGrid()
 if(activeStory)fillReader()
})
options.forEach((button,i)=>button.onclick=()=>{selectedBase=i;updateStoryArt()})
turn.onclick=async()=>{
 if(model){stopModel();return}
 const id=++request
 turn.disabled=true
 turn.textContent=local(['加载中…','Loading…'])
 try{
  const {mountModel}=await import('./story-model.js')
  if(request!==id)return
  model=mountModel(orbit,activeStory,suggest(activeStory.prompt)[selectedBase])
  orbit.hidden=false
  byId('chosen-art').hidden=true
  turn.textContent=local(['查看静物图','View still'])
  const hint=local(['左右拖动，或使用方向键旋转','Drag sideways or use the arrow keys to rotate'])
  orbit.setAttribute('aria-label',hint)
  byId('model-status').textContent=hint
  orbit.focus({preventScroll:true})
 }catch{
  if(request!==id)return
  stopModel()
  byId('model-status').textContent=local(['3D 需要图形加速，仍可切换釉面。','3D requires WebGL. You can still compare the two glazes.'])
 }finally{if(id===request)turn.disabled=false}
}
// The draft stays on this page until the author chooses an email app or copies it.
const mailDialog=byId('story-mail'),draft=byId('story-draft'),note=byId('mail-note')
const address=byId('story-address'),openEmail=byId('open-email')
let template=''
function syncEmail(){
 const subject=local(['我的轮间作品','My Wheel & Clay story'])
 openEmail.href='mailto:'+address.textContent+'?subject='+encodeURIComponent(subject)+'&body='+encodeURIComponent(draft.value.replaceAll('\n','\r\n'))
 note.textContent=''
}
function openMailDialog(){
 const untouched=draft.value===template
 template=local(['作品链接或作品卡：\n创作缘由：\n我尝试了什么：\n使用感受：','My 3D link or attached card\nWhy I made it\nWhat I tried\nWhat helped or got in the way'])
 if(untouched)draft.value=template
 byId('close-mail').setAttribute('aria-label',local(['关闭','Close']))
 syncEmail()
 mailDialog.showModal()
 mailDialog.scrollTop=0
}
function closeMailDialog(){
 mailDialog.close()
 history.replaceState(null,'','#submit-story')
 byId('submit-story').focus({preventScroll:true})
 byId('submit-story').scrollIntoView({block:'nearest',behavior:'instant'})
}
byId('close-mail').onclick=closeMailDialog
mailDialog.oncancel=e=>{e.preventDefault();closeMailDialog()}
mailDialog.onclick=e=>{if(e.target===mailDialog)closeMailDialog()}
draft.oninput=syncEmail
openEmail.onclick=()=>{
 note.textContent=local(['请在邮件应用中确认发送。如果没有弹出窗口，可用下方方法。','Finish sending in your email app. If nothing opens, use webmail below.'])
}
async function copyMailPart(field){
 const isDraft=field===draft
 try{
  await navigator.clipboard.writeText(isDraft?draft.value:address.textContent)
  note.textContent=isDraft?local(['草稿已复制','Draft copied']):local(['邮箱地址已复制','Email address copied'])
 }catch{
  if(isDraft){draft.focus();draft.select()}
  else{
   const range=document.createRange()
   range.selectNodeContents(address)
   const selection=window.getSelection()
   selection.removeAllRanges()
   selection.addRange(range)
  }
  note.textContent=local(['已选中内容，请长按或用键盘复制。','Text selected. Long press or use your keyboard to copy.'])
 }
}
byId('copy-address').onclick=()=>copyMailPart(address)
byId('copy-story').onclick=()=>copyMailPart(draft)
window.addEventListener('hashchange',routeStory)
fillGrid()
routeStory()
