import React,{useState,useEffect} from "react";

const paper = {"Citizen CY-02":[1400,171.52],"DNP DS620":[800,109.90]};
const categories=[...Object.keys(paper),"Matériel","Logiciels et IA","Déplacements","Assurance","Publicité","Entretien","Autre"];
const money=c=>(c/100).toLocaleString("fr-FR",{style:"currency",currency:"EUR"});
const endpoint="/api/admin/expenses";
function blank(){
  return {id:crypto.randomUUID(),version:0,date:new Date().toLocaleDateString("sv-SE"),category:"Autre",label:"",supplier:"",invoice:"",qty:1,price:""};
}
async function request(body){
  const res=await fetch(endpoint,body?{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}:{});
  const data=await res.json();
  if(!res.ok)throw Error(data.message||"Accès refusé");
  return data;
}
export default function Expenses(){
  const [rows,setRows]=useState(null), [form,setForm]=useState(blank);
  const [period,setPeriod]=useState(String(new Date().getFullYear()));
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  useEffect(()=>{request().then(setRows).catch(e=>setError(e.message))},[]);
  const visible=(rows||[]).filter(r=>r.data.date.startsWith(period));
  const sum=list=>list.reduce((v,{data:d})=>v+d.qty*d.cents,0);
  const cents=Math.round(Number(form.price)*100);
  async function save(body){
    setBusy(true);setError("");
    try{
      await request(body);
      setForm(blank());
      if(!body.remove&&!body.date.startsWith(period))setPeriod(body.date.slice(0,4));
      setRows(null);
      setRows(await request());
    }catch(e){setError(e.message)}
    finally{setBusy(false)}
  }
  function field(key,title,props={}){
    return <label>{title}<input style={{width:"100%"}} maxLength={160} {...props} value={form[key]} onChange={e=>setForm({...form,[key]:e.target.value})}/></label>
  }
  return <section className="panel">
    <h3>Achats et dépenses</h3>
    <p className="muted">Les tarifs papier sont modifiables. Enregistre les entrées de stock séparément à la réception.</p>
    {error&&<p role="alert">{error} <button onClick={()=>location.reload()}>Recharger</button></p>}
    {rows&&<>
      <form onSubmit={e=>{e.preventDefault();if(!busy)save({...form,qty:Number(form.qty),cents})}}>
        <fieldset disabled={busy} style={{border:0,padding:0,display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(155px,1fr))",gap:12}}>
          {field("date","Date d’achat",{type:"date",required:true})}
          <label>Catégorie<select style={{width:"100%"}} value={form.category} onChange={e=>{
            const category=e.target.value,p=paper[category];
            setForm({...form,category,label:p?"Papier "+category:"",price:p?p[1].toFixed(2):"",qty:1});
          }}>{categories.map(c=><option key={c}>{c}</option>)}</select></label>
          {field("label","Libellé",{required:true})}
          {field("supplier","Fournisseur")}
          {field("invoice","N° de facture")}
          {field("qty",paper[form.category]?"Cartons":"Quantité",{type:"number",min:1,max:9999,required:true})}
          {field("price","Prix unitaire TTC (€)",{type:"number",min:0.01,max:999999.99,step:0.01,required:true})}
          <button>{form.version?"Modifier":"Enregistrer"} · {money(cents*form.qty)}</button>
          {form.version>0&&<button type="button" onClick={()=>setForm(blank())}>Annuler</button>}
        </fieldset>
      </form>
      <hr/>
      <label>Période <select value={period} onChange={e=>setPeriod(e.target.value)}>
        <option value="">Tout l’historique</option>
        {[...new Set([period,...rows.flatMap(r=>[r.data.date.slice(0,4),r.data.date.slice(0,7)])])].filter(Boolean).sort().reverse().map(v=><option key={v}>{v}</option>)}
      </select></label>
      <h3>Total TTC · {money(sum(visible))}</h3>
      {categories.map(c=>{
        const group=visible.filter(r=>r.data.category===c);
        if(!group.length)return null;
        const count=group.reduce((n,r)=>n+r.data.qty,0);
        return <p key={c}>{c} · {money(sum(group))} {paper[c]&&(" · "+count+" carton(s) · "+(count*paper[c][0])+" tirages théoriques")}</p>
      })}
      {!visible.length&&<p>Aucune dépense sur cette période.</p>}
      <div style={{overflowX:"auto"}}><table style={{width:"100%"}}><thead><tr>{["Date","Achat","Fournisseur / facture","Qté × prix TTC","Total TTC","Actions"].map(h=><th key={h}>{h}</th>)}</tr></thead>
      <tbody>{visible.map(({id,version,data:d})=><tr key={id}>
        <td>{d.date.split("-").reverse().join("/")}</td><td>{d.label}<br/><small>{d.category}</small></td>
        <td>{d.supplier} {d.invoice}</td><td>{d.qty} × {money(d.cents)}</td><td>{money(d.qty*d.cents)}</td>
        <td><button disabled={busy} onClick={e=>{setForm({...d,id,version,price:(d.cents/100).toFixed(2)});e.currentTarget.closest("section").scrollIntoView()}}>Modifier</button>
        <button disabled={busy||!!form.version} onClick={()=>confirm("Supprimer "+d.label+" pour "+money(d.qty*d.cents)+" ?")&&save({id,version,remove:true})}>Supprimer</button></td>
      </tr>)}</tbody></table></div>
    </>}
  </section>
}
