import React,{useEffect,useState} from 'react';
import {createPortal} from 'react-dom';
const api='/api/admin/portrait-choices';
export default function PortraitChoices({event,textOnly=false}){
 const [rows,setRows]=useState(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 const enabled=event?.preparation?.portalPermissions?.organizerPortraitIA;
 async function load(){
  try{
   const r=await fetch(event?api+"?eventId="+encodeURIComponent(event.id):api,{cache:'no-store'});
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
 if(!list.length&&!error&&(!event||!enabled)&&!textOnly)return null;
 if(textOnly&&!list.length)return <p role="status">{error||(!rows?'Chargement…':enabled?'En attente de la validation de l’organisateur.':'Aucune sélection enregistrée pour cet événement.')}</p>;
 return <section className="card" style={{border:'1px solid #c39b54',margin:'12px 0',padding:14}}>
 <strong role="status">✨ Portrait IA · {event?(list.length?(list[0].configured?'🔵 Configuration LumaBooth effectuée':'🟢 Sélection validée'):!rows?'Chargement…':'🟠 En attente de sélection'):list.length+' sélection(s) à configurer'}</strong>
 {error&&<p role="alert">{error} <button type="button" onClick={load}>Actualiser</button></p>}
 {list.map(r=><details key={r.id} open={!!event} style={{padding:'10px 0'}}>
 <summary style={{cursor:'pointer'}}>{r.name} · {new Date(r.eventDate).toLocaleDateString('fr-FR')} · {r.ids.length}/15 · Reçue le {new Date(r.sentAt).toLocaleString('fr-FR')}</summary>
 {textOnly?<><ol style={{paddingLeft:26}}>
 {r.models.map(m=><li key={m.id} style={{padding:'8px 0',borderBottom:'1px solid #ffffff24'}}><b style={{color:'#f5d894'}}>{m.id}</b> · {m.name} <small style={{display:'block',color:'#bec7d4'}}>{m.category}</small></li>)}
 </ol>
 <a style={{display:'inline-block',color:'#ffd98b',margin:'0 14px 14px 0'}} download={'Portraits-IA-'+r.name+'.txt'} href={'data:text/plain;charset=utf-8,'+encodeURIComponent('\uFEFF'+r.name+' · '+new Date(r.eventDate).toLocaleDateString('fr-FR')+'\r\n'+r.models.map(m=>m.id+' · '+m.category+' · '+m.name).join('\r\n'))}>Télécharger la liste (.txt)</a></>:<div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(110px,1fr))',gap:10,margin:'12px 0'}}>
 {r.models.map(m=><div key={m.id}><img loading="lazy" referrerPolicy="no-referrer" alt={m.name} style={{display:'block',width:'100%',maxWidth:145,borderRadius:8}} src={'https://lumasoft-bz.dslrbooth.com/booth_apps/assets/ai_portraits/'+m.file+'.jpg?width=480'}/><b>{m.id} · {m.name}</b><br/><small>{m.category}</small></div>)}
 </div>}
 <button type="button" className="primary" disabled={busy} onClick={()=>mark(r)}>{r.configured?'Remettre à configurer':'Marquer comme configuré dans LumaBooth'}</button>
 </details>)}</section>
}

function PortraitMenu({event}){
 const [open,setOpen]=useState(false);
 const dialog=React.useRef(null);
 useEffect(()=>{if(open&&dialog.current&&!dialog.current.open)dialog.current.showModal()},[open]);
 return <><button type="button" onClick={e=>{const menu=e.currentTarget.closest('details');if(menu)menu.open=false;setOpen(true)}}>✨ Portrait IA</button>
 {open&&createPortal(<dialog ref={dialog} onClose={()=>setOpen(false)} aria-label="Portrait IA" style={{width:'min(94vw,640px)',maxHeight:'85dvh',overflowY:'auto',background:'#111318',color:'#fafafa',border:'1px solid #b8944d',borderRadius:18,padding:'0 18px 14px'}}>
 <div style={{position:'sticky',top:0,background:'#111318',padding:'14px 0',display:'flex',alignItems:'center',gap:12,justifyContent:'space-between',zIndex:2}}><strong>Portrait IA · {event.name}</strong><button type="button" onClick={()=>dialog.current.close()}>Fermer ×</button></div>
 <PortraitChoices key={event.id} event={event} textOnly/>
 </dialog>,document.body)}</>
}
PortraitChoices.Menu=PortraitMenu;
