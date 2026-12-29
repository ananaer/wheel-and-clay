// Loaded only when a reader asks to turn a vessel.
import * as THREE from './three.module.min.js'
import './pottery.js'
import {GLAZES,glazeCanvas} from './glaze.js'

export function mountModel(canvas,study,recipe){
 const renderer=new THREE.WebGLRenderer({canvas,alpha:true,antialias:true})
 renderer.setPixelRatio(Math.min(devicePixelRatio,2))
 renderer.setSize(480,520,false)
 const scene=new THREE.Scene()
 const bowl=study.form==='bowl',h=bowl?1.78:2.65
 const profile=window.Pottery.fromAnchors(study.outline)
 const points=profile.map((r,i)=>new THREE.Vector2(r,h*i/(profile.length-1)))
 const lip=profile.at(-1)
 points.push(new THREE.Vector2(lip-.03,h+.025),new THREE.Vector2(lip-.065,h))
 for(let i=profile.length-2;i>=0;i--)points.push(new THREE.Vector2(profile[i]-.07,.09+(h-.09)*i/(profile.length-1)))
 points.push(new THREE.Vector2(.001,.09))
 const geometry=new THREE.LatheGeometry(points,128)
 const uv=geometry.attributes.uv
 for(let i=0;i<uv.count;i++)uv.setY(i,Math.min(1,geometry.attributes.position.getY(i)/h))
 const mat=new THREE.MeshStandardMaterial({roughness:.27,side:THREE.DoubleSide})
 const model=new THREE.Mesh(geometry,mat)
 model.position.y=-h/2
 model.rotation.y=Math.PI/3
 scene.add(model)
 const front=new THREE.DirectionalLight(0xffeedc,2.25)
 front.position.set(-4,6,6)
 const back=new THREE.DirectionalLight(0xfff4e8,2)
 back.position.set(3,2,-3)
 scene.add(front,back,new THREE.HemisphereLight(0xfff9f1,0xdcb8a4,1.5))
 const size=bowl?1.72:1.9
 const camera=new THREE.OrthographicCamera(-size*480/520,size*480/520,size,-size,.1,25)
 camera.position.set(0,bowl?3.7:2,10)
 camera.lookAt(0,0,0)
 function draw(){renderer.render(scene,camera)}
 function update({pattern,tone}){
  mat.map?.dispose()
  mat.map=new THREE.CanvasTexture(glazeCanvas(pattern,GLAZES[tone].color))
  mat.map.colorSpace=THREE.SRGBColorSpace
  mat.needsUpdate=true
  canvas.dataset.pattern=String(pattern)
  draw()
 }
 update(recipe)
 let x=null
 canvas.onpointerdown=e=>{x=e.clientX;canvas.setPointerCapture(e.pointerId)}
 canvas.onpointermove=e=>{
  if(x===null)return
  model.rotation.y+=(e.clientX-x)*Math.PI*2/canvas.clientWidth
  x=e.clientX
  draw()
 }
 canvas.onlostpointercapture=()=>{x=null}
 canvas.onkeydown=e=>{
  if(!['ArrowLeft','ArrowRight'].includes(e.key))return
  e.preventDefault()
  model.rotation.y+=e.key==='ArrowLeft'?-.24:.24
  draw()
 }
 return {update,dispose(){
  canvas.onpointerdown=canvas.onpointermove=canvas.onlostpointercapture=canvas.onkeydown=null
  mat.map.dispose()
  geometry.dispose()
  mat.dispose()
  renderer.dispose()
 }}
}
