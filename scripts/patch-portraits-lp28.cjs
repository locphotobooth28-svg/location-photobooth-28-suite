const fs=require('node:fs');
const read=f=>fs.readFileSync(f,'utf8');
function once(s,key,newText){
 if(s.split(key).length!==2)throw Error('Repère LP28 absent ou ambigu '+key);
 return s.replace(key,()=>newText)
}
function patch(app,server){
 if(!app.includes('LP28PortraitPanel')){
 const key='checked={portalPermissions.organizerMathis}';
 const i=app.indexOf(key),j=app.lastIndexOf('<tr>',i);
 if(i<0||j<0||i-j>600)throw Error('Table des droits LP28 introuvable');
 app=app.slice(0,j)+'<tr><td className="lp28-feature">✨ Portrait IA<small>Catalogue de 15 choix maximum</small></td><td><span className="lp28-check"><input aria-label="Activer Portrait IA pour l’organisateur" type="checkbox" checked={portalPermissions.organizerPortraitIA===true} onChange={e=>setPortalPermissions(p=>({...p,organizerPortraitIA:e.target.checked}))}/></span></td><td className="lp28-dash">—</td><td></td></tr>'+app.slice(j);
 const start=app.indexOf('const [portalPermissions,setPortalPermissions]'),pos=app.indexOf('return {',start);
 if(start<0||pos-start>1200||pos<0||!app.slice(start,pos).includes('const saved='))throw Error('Initialisation des droits inconnue');
 app=app.slice(0,pos)+'return {organizerPortraitIA:saved.organizerPortraitIA===true,'+app.slice(pos+8);
 const home='{portalTab==="home"&&<section className="lp28-tab-home">';
 app=once(app,home,'{organizer&&<div hidden={portalTab!=="home"}>{portalPermissions.organizerPortraitIA===true?<LP28PortraitPanel key={token} token={token}/>:<LP28PortraitOffer/>}</div>}\n'+home);
 app+=`
function LP28PortraitPanel({token}){
 const [opened,open]=React.useState(false);
 return <details className="portal-section" onToggle={e=>{if(e.currentTarget.open)open(true)}}>
 <summary style={{cursor:"pointer",padding:14,fontWeight:700}}>✨ Mes portraits IA · Jusqu’à 15 choix</summary>
 {opened&&<iframe referrerPolicy="no-referrer" title="Catalogue Portrait IA" src={"/api/guest/"+encodeURIComponent(token)+"/portraits-ia"} style={{width:"100%",height:"78vh",border:0,borderRadius:16}}/>}
 </details>
}
`;
 }
 if(!server.includes('function lp28PortraitAllowed')){
 const api='app.get("/api/guest/:token/portal"';
 server=once(server,api,`
function lp28PortraitAllowed(access){
 if(access?.role!=="ORGANIZER"||!access.event?.portalEnabled)return false;
 let prep=access.event.preparation;
 if(typeof prep==="string"){try{prep=JSON.parse(prep)}catch{return false}}
 return prep?.portalPermissions?.organizerPortraitIA===true;
}
app.get("/api/guest/:token/portraits-ia",async(req,res)=>{
 res.set({"Cache-Control":"private, no-store","Referrer-Policy":"no-referrer","X-Robots-Tag":"noindex"});
 try{
 const access=await portalAccess(req.params.token);
 if(!lp28PortraitAllowed(access))return res.status(403).send("Portrait IA indisponible.");
 return res.sendFile(path.join(__dirname,"portraits-lp28.html"),{cacheControl:false});
 }catch{return res.status(500).send("Catalogue indisponible.")}
});
`+api);
 const perms='const portalPermissions={organizerContract:savedPortal';
 server=once(server,perms,'const portalPermissions={organizerPortraitIA:lp28PortraitAllowed(access),organizerContract:savedPortal');
 }
 if(!app.includes('function LP28PortraitOffer(')){
 const offer=JSON.stringify(read('Offre-Portrait-IA.html'));
 app+='\nfunction LP28PortraitOffer(){return <details className="portal-section"><summary style={{cursor:"pointer",padding:14,fontWeight:700}}>✨ Découvrir Portrait IA · Dès 40 €</summary><iframe loading="lazy" referrerPolicy="no-referrer" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" title="Exemples et tarifs Portrait IA" style={{width:"100%",height:"78vh",border:0,borderRadius:16}} srcDoc={'+offer+'}/></details>}\n';
 }
 if(!app.includes('import LP28PortraitChoices from')){
 const dashboard='{isAdmin&&(activeSavOps.length>0||latestInfoSav)';
 const title='<h2>{safeText(event.name)||"Événement"}</h2>';
 const idx=app.indexOf(title),after=app.indexOf('</button>',idx);
 const point=app.indexOf('</div>',after)+6;
 if(idx<0||after<0||point<6||point-idx>1500)throw Error('Fiche événement introuvable');
 app=app.slice(0,point)+'\n{isAdmin&&<LP28PortraitChoices key={event.id} event={event}/>}\n'+app.slice(point);
 app=once(app,dashboard,'{isAdmin&&view==="dashboard"&&<LP28PortraitChoices/>}\n'+dashboard);
 app='import LP28PortraitChoices from "./PortraitChoices.jsx";\n'+app;
 }
 if(!server.includes('require("./portraitChoices.cjs")')){
 const marker='app.get("/api/guest/:token/portraits-ia"';
 server=once(server,marker,'require("./portraitChoices.cjs")({app,prisma,adminOnly,portalAccess,allowed:lp28PortraitAllowed});\n'+marker);
 }
 return [app,server];
}
module.exports=patch;
if(require.main===module){
 const a='client/src/App.jsx',s='server.js';
 const [app,server]=patch(read(a),read(s));
 fs.writeFileSync(a,app);fs.writeFileSync(s,server);
}
