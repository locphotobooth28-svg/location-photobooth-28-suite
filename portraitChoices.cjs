const fs=require('node:fs'),crypto=require('node:crypto');
const source=fs.readFileSync(require('node:path').join(__dirname,'portraits-lp28.html'),'utf8');
const models=JSON.parse(source.split('const data=')[1].split(',$=')[0]).map(([category,name,file],i)=>({
 id:(i<118?'P':'A')+String(i<118?i+1:i-117).padStart(3,'0'),category,name,file
}));
const byId=new Map(models.map(m=>[m.id,m]));
const prefix='lp28PortraitChoices:';
module.exports=function mount({app,prisma,adminOnly,portalAccess,allowed}){
 const db=prisma.appSetting;
 const guard=fn=>async(req,res)=>{
  res.set('Cache-Control','private, no-store');
  try{await fn(req,res)}catch(e){
   if(e.code==='P2002')return conflict(res);
   console.error('Portrait choices',e.code||e.name);
   res.status(500).json({message:'Enregistrement indisponible. Réessayez.'});
  }
 };
 const conflict=res=>res.status(409).json({message:'La sélection a changé. Téléchargez votre liste avant de recharger le portail.'});
 const url='/api/guest/:token/portraits-ia/selection';
 async function guest(req,res,save){
  const access=await portalAccess(req.params.token);
  if(!allowed(access))return res.status(403).json({message:'Accès indisponible. Contactez Johan.'});
  const key=prefix+access.event.id;
  const row=await db.findUnique({where:{key}});
  const old=row?JSON.parse(row.value):null;
  if(!save)return res.json(old||{ids:[],revision:null});
  const ids=req.body?.ids;
  if(!req.is('application/json')||!Array.isArray(ids)||ids.length<1||ids.length>15||new Set(ids).size!==ids.length||!ids.every(id=>byId.has(id)))
   return res.status(400).json({message:'Sélectionnez entre 1 et 15 modèles distincts.'});
  if(old&&JSON.stringify(old.ids)===JSON.stringify(ids))return res.json(old);
  if(req.body.revision!==(old?.revision??null))return conflict(res);
  const next={ids,revision:crypto.randomUUID(),sentAt:new Date().toISOString(),configured:false};
  const value=JSON.stringify(next);
  if(row){
   const result=await db.updateMany({where:{key,value:row.value},data:{value}});
   if(!result.count)return conflict(res);
  }else await db.create({data:{key,value}});
  res.json(next);
 }
 app.get(url,guard((req,res)=>guest(req,res,false)));
 app.post(url,guard((req,res)=>guest(req,res,true)));
 const admin='/api/admin/portrait-choices';
 app.get(admin,adminOnly,guard(async(req,res)=>{
  const eventId=req.query?.eventId;
  const rows=await db.findMany({where:{key:typeof eventId==='string'?prefix+eventId:{startsWith:prefix}}});
  const events=await prisma.event.findMany({where:{id:{in:rows.map(r=>r.key.slice(prefix.length))}},select:{id:true,name:true,eventDate:true}});
  const map=new Map(events.map(e=>[prefix+e.id,e]));
  const list=rows.filter(r=>map.has(r.key)).map(r=>{
   const rec=JSON.parse(r.value);
   return {...map.get(r.key),...rec,models:rec.ids.map(id=>byId.get(id))};
  }).sort((a,b)=>b.sentAt.localeCompare(a.sentAt));
  res.json({list});
 }));
 app.put(admin+'/:id',adminOnly,guard(async(req,res)=>{
  const key=prefix+req.params.id, row=await db.findUnique({where:{key}});
  if(!row||typeof req.body?.configured!=='boolean')return res.status(400).json({message:'Sélection introuvable.'});
  const rec=JSON.parse(row.value);
  if(rec.revision!==req.body.revision)return conflict(res);
  const value=JSON.stringify({...rec,configured:req.body.configured});
  if(!(await db.updateMany({where:{key,value:row.value},data:{value}})).count)return conflict(res);
  res.json({ok:true});
 }));
};
