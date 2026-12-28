import React,{useEffect,useState} from 'react';
const api='/api/admin/portrait-choices';
export default function PortraitChoices({event}){
 const [rows,setRows]=useState(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 const enabled=event?.preparation?.portalPermissions?.organizerPortraitIA;
 async function load(){
  try{
   const r=await fetch(api,{cache:'no-store'});
   if(!r.ok)throw Error();
   const data=await r.json();setRows(data.list);setError('');
  }catch{setError('Impossible de charger les choix IA.')}
 }
 useEffect(()=>{
  load();const tick=()=>{if(!document.hidden)load()};
  const timer=setInterval(tick,30000);document.addEventListener('visibilitychange',tick);
  return ()=>{clearInterval(timer);document.removeEventListener('visibilitychange',tick)};
 },[]);
 async function mark(row){
  setBusy(true);
  try{
   const r=await fetch(api+'/'+encodeURIComponent(row.id),{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision:row.revision,configured:!row.configured})});
   await load();if(!r.ok)setError('Statut non enregistré. Vérifiez la dernière sélection.');
  }catch{setError('Impossible de mettre à jour le statut.')}finally{setBusy(false)}
 }
 const list=(rows||[]).filter(r=>event?r.id===event.id:!r.configured);
 if(!list.length&&!error&&(!event||!enabled))return null;
 return <section className="card" style={{border:'1px solid #c39b54',margin:'12px 0',padding:14}}>
 <strong role="status">✨ Portrait IA · {event?(list.length?(list[0].configured?'🔵 Configuration LumaBooth effectuée':'🟢 Sélection validée'):!rows?'Chargement…':'🟠 En attente de sélection'):list.length+' sélection(s) à configurer'}</strong>
 {error&&<p role="alert">{error} <button type="button" onClick={load}>Actualiser</button></p>}
 {list.map(r=><details key={r.id} open={!!event} style={{padding:'10px 0'}}>
 <summary style={{cursor:'pointer'}}>{r.name} · {new Date(r.eventDate).toLocaleDateString('fr-FR')} · {r.ids.length}/15 · Reçue le {new Date(r.sentAt).toLocaleString('fr-FR')}</summary>
 <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(110px,1fr))',gap:10,margin:'12px 0'}}>
 {r.models.map(m=><div key={m.id}><img loading="lazy" referrerPolicy="no-referrer" alt={m.name} style={{display:'block',width:'100%',maxWidth:145,borderRadius:8}} src={'https://lumasoft-bz.dslrbooth.com/booth_apps/assets/ai_portraits/'+m.file+'.jpg?width=480'}/><b>{m.id} · {m.name}</b><br/><small>{m.category}</small></div>)}
 </div>
 <button type="button" className="primary" disabled={busy} onClick={()=>mark(r)}>{r.configured?'Remettre à configurer':'Marquer comme configuré dans LumaBooth'}</button>
 </details>)}</section>
}
