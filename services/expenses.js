module.exports = function registerExpenses(app, prisma, adminOnly) {
  const path = "/api/admin/expenses";
  let ready;
  function route(handler) {
    return async (req,res) => {
      try {
        ready ??= prisma.$executeRaw`CREATE TABLE IF NOT EXISTS lp28_expenses (
          id TEXT PRIMARY KEY, version INTEGER NOT NULL DEFAULT 1, data JSONB NOT NULL
        )`.catch(err=>{ready=null;throw err});
        await ready;
        await handler(req,res);
      } catch(err) {
        console.error("expenses",err.code);
        res.status(500).json({message:"Registre indisponible. Recharge la page avant de réessayer."});
      }
    };
  }
  app.get(path,adminOnly,route(async(req,res)=>{
    res.set("Cache-Control","no-store");
    res.json(await prisma.$queryRaw`SELECT * FROM lp28_expenses ORDER BY data->>'date' DESC, id`);
  }));
  app.post(path,adminOnly,route(async(req,res)=>{
    const {id,version,date,category,label,supplier,invoice,qty,cents,remove}=req.body||{};
    const invalid=()=>res.status(400).json({message:"Vérifie les champs de la dépense."});
    if(!/^[a-f0-9-]{36}$/.test(id)||!Number.isInteger(version)||version<0)return invalid();
    let result;
    if(remove===true){
      result=await prisma.$executeRaw`DELETE FROM lp28_expenses WHERE id=${id} AND version=${version}`;
    }else{
      if(!/^\d{4}-\d\d-\d\d$/.test(date)||!Number.isFinite(Date.parse(date))||
        new Date(date).toISOString().slice(0,10)!==date||
        ![category,label,supplier,invoice].every(x=>typeof x==="string"&&x.length<=160)||
        !category.trim()||!label.trim()||!Number.isInteger(qty)||qty<1||qty>9999||
        !Number.isInteger(cents)||cents<1||cents>99999999)return invalid();
      const data=JSON.stringify({date,category,label,supplier,invoice,qty,cents});
      result=version===0
        ? await prisma.$executeRaw`INSERT INTO lp28_expenses(id,data) VALUES (${id},${data}::jsonb) ON CONFLICT DO NOTHING`
        : await prisma.$executeRaw`UPDATE lp28_expenses SET data=${data}::jsonb,version=version+1 WHERE id=${id} AND version=${version}`;
    }
    if(!result)return res.status(409).json({message:"Ligne déjà enregistrée, modifiée ou supprimée. Recharge la page."});
    res.json({ok:true});
  }));
};
