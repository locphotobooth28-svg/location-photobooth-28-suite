require("dotenv").config();

const express = require("express");
const session = require("express-session");
const path = require("path");
const crypto = require("crypto");
let webpush=null;
try{webpush=require("web-push");}catch{console.warn("web-push non installé : notifications Push désactivées.");}
const QRCode = require("qrcode");
const fs = require("fs");
let firebaseAdmin=null;
try{firebaseAdmin=require("firebase-admin");}catch{console.warn("firebase-admin non installé : Push Android natif désactivé.");}
const multer = require("multer");
const prisma = require("./lib/prisma");
const googleService = require("./services/googleService");
const contractService = require("./services/contractService");
const { ensureCatalog, ensureSelectedMaterials } = require("./lib/catalog");

const app = express();
const PORT = process.env.PORT || 3000;
const MEMORIES_DIR = process.env.MEMORIES_DIR || path.join(__dirname, "uploads", "memories");
fs.mkdirSync(MEMORIES_DIR, { recursive: true });
const memoriesStorage = multer.diskStorage({
  destination: (req,file,cb)=>cb(null,MEMORIES_DIR),
  filename: (req,file,cb)=>{
    const ext=path.extname(file.originalname||"").toLowerCase().replace(/[^.a-z0-9]/g,"").slice(0,8);
    cb(null,`${Date.now()}-${crypto.randomBytes(10).toString("hex")}${ext}`);
  }
});
const memoriesUpload = multer({
  storage: memoriesStorage,
  limits:{fileSize:25*1024*1024,files:100},
  fileFilter:(req,file,cb)=>{
    const ok=["image/jpeg","image/png","image/webp","image/heic","image/heif","video/mp4","video/quicktime"].includes(file.mimetype);
    cb(ok?null:new Error("Format non autorisÃ©."),ok);
  }
});

const documentUpload = multer({
  storage:multer.memoryStorage(),
  limits:{
    fileSize:15*1024*1024,
    files:1
  },
  fileFilter:(req,file,cb)=>{
    const name=String(file.originalname||"").toLowerCase();
    const mime=String(file.mimetype||"").toLowerCase();
    const okExt=/\.(pdf|doc|docx|xls|xlsx|jpg|jpeg|png)$/i.test(name);
    const okMime=[
      "application/pdf",
      "application/msword",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.ms-excel",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "image/jpeg","image/png"
    ].includes(mime);
    const ok=okExt||okMime;
    cb(ok?null:new Error("Formats autorisés : PDF, Word, Excel, JPG et PNG."),ok);
  }
});

app.set("trust proxy", 1);
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));

app.use(session({
  name: "lp28.sid",
  secret: process.env.SESSION_SECRET || "change-me-location-photobooth-28-suite",
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: "auto",
    maxAge: 12 * 60 * 60 * 1000
  }
}));

const ADMIN_EMAIL = String(process.env.ADMIN_EMAIL || "admin@locationphotobooth28.fr").trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "change-moi";
const TRUST_COOKIE = "lp28.trusted";
const TRUST_DAYS = 30;

function sha256(value){ return crypto.createHash("sha256").update(String(value)).digest("hex"); }
function randomToken(bytes=32){ return crypto.randomBytes(bytes).toString("base64url"); }
function normalizePhone(value){ return String(value||"").replace(/[^0-9+]/g,"").trim() || null; }
function normalizeEmail(value){ return String(value||"").trim().toLowerCase() || null; }
function normalizeUsername(value){ return String(value||"").trim().toLowerCase() || null; }
function normalizePersonName(value){ return String(value||"").trim().replace(/\s+/g," "); }
function parseCookies(req){
  return Object.fromEntries(String(req.headers.cookie||"").split(";").map(v=>v.trim()).filter(Boolean).map(v=>{const i=v.indexOf("=");return i<0?[v,""]:[v.slice(0,i),decodeURIComponent(v.slice(i+1))]}));
}
function hashPassword(password){
  const salt=crypto.randomBytes(16);
  const key=crypto.scryptSync(String(password),salt,64);
  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}
function verifyPassword(password,stored){
  const [kind,saltHex,keyHex]=String(stored||"").split("$");
  if(kind!=="scrypt"||!saltHex||!keyHex)return false;
  const expected=Buffer.from(keyHex,"hex");
  const actual=crypto.scryptSync(String(password),Buffer.from(saltHex,"hex"),expected.length);
  return actual.length===expected.length && crypto.timingSafeEqual(actual,expected);
}
const B32="ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32Encode(buf){let bits=0,value=0,out="";for(const byte of buf){value=(value<<8)|byte;bits+=8;while(bits>=5){out+=B32[(value>>>(bits-5))&31];bits-=5}}if(bits>0)out+=B32[(value<<(5-bits))&31];return out;}
function base32Decode(text){let bits=0,value=0,out=[];for(const ch of String(text).toUpperCase().replace(/=+$/,"")){const idx=B32.indexOf(ch);if(idx<0)continue;value=(value<<5)|idx;bits+=5;if(bits>=8){out.push((value>>>(bits-8))&255);bits-=8}}return Buffer.from(out);}
function totpCode(secret,step=Math.floor(Date.now()/30000)){
  const key=base32Decode(secret); const b=Buffer.alloc(8); b.writeBigUInt64BE(BigInt(step));
  const h=crypto.createHmac("sha1",key).update(b).digest(); const o=h[h.length-1]&15;
  const n=((h[o]&127)<<24)|(h[o+1]<<16)|(h[o+2]<<8)|h[o+3]; return String(n%1000000).padStart(6,"0");
}
function verifyTotp(secret,code){ const c=String(code||"").replace(/\D/g,""); if(c.length!==6)return false; const step=Math.floor(Date.now()/30000); return [-1,0,1].some(d=>{const a=Buffer.from(totpCode(secret,step+d));const b=Buffer.from(c);return a.length===b.length&&crypto.timingSafeEqual(a,b)}); }
function accountStatus(u){
  const p=u?.permissions&&typeof u.permissions==="object"&&!Array.isArray(u.permissions)?u.permissions:{};
  return String(p.accountStatus||"").toUpperCase() || (u?.active===false?"BLOCKED":"ACTIVE");
}
function safeUser(u){
  const firstName=u.firstName||String(u.name||"").trim().split(/\s+/)[0]||null;
  const lastName=u.lastName||null;
  const displayName=[firstName,lastName].filter(Boolean).join(" ")||u.name||u.username||u.email;
  return {
    id:u.id,name:u.name,firstName,lastName,displayName,collaboratorId:u.collaboratorId||null,
    email:u.email,phone:u.phone,username:u.username,role:u.role,active:u.active,
    accountStatus:accountStatus(u),permissions:u.permissions||{},totpEnabled:u.totpEnabled,
    lastLoginAt:u.lastLoginAt,createdAt:u.createdAt
  };
}
function passwordPolicyError(password){
  const p=String(password||"");
  if(p.length<8)return "Le mot de passe doit contenir au minimum 8 caractères.";
  if(!/[A-ZÀ-ÖØ-Ý]/.test(p))return "Le mot de passe doit contenir au moins une majuscule.";
  if(!/[0-9]/.test(p))return "Le mot de passe doit contenir au moins un chiffre.";
  if(!/[^A-Za-z0-9À-ÖØ-öø-ÿ]/.test(p))return "Le mot de passe doit contenir au moins un caractère spécial.";
  return null;
}
function permissionsObject(u){
  return u?.permissions&&typeof u.permissions==="object"&&!Array.isArray(u.permissions)?u.permissions:{};
}
function eventIsGifted(event){
  let p=event?.preparation;
  if(typeof p==="string"){try{p=JSON.parse(p);}catch{p={};}}
  return Boolean(p&&typeof p==="object"&&p.gifted===true);
}
function eventOperationalRemaining(event){
  if(!event || event.balancePaid || eventIsGifted(event))return 0;
  const stored=Number(event.balance);
  if(Number.isFinite(stored) && stored>0)return Math.max(stored,0);
  const total=Number(event.totalPrice);
  const deposit=Number(event.deposit);
  if(Number.isFinite(total)){
    return Math.max(total-(Number.isFinite(deposit)?deposit:0),0);
  }
  return 0;
}
function effectiveCollaboratorPermissions(event,access){
  let prep=event?.preparation;
  if(typeof prep==="string"){try{prep=JSON.parse(prep);}catch{prep={};}}
  const saved=prep?.collaboratorPermissions&&typeof prep.collaboratorPermissions==="object"
    ? prep.collaboratorPermissions
    : {};
  const pick=(key,fallback)=>saved[key]!==undefined ? saved[key]===true : fallback===true;
  return {
    canSeeClient:pick("canSeeClient",access?.canSeeClient),
    canSeeContract:pick("canSeeContract",access?.canSeeContract),
    canSeeInvoice:pick("canSeeInvoice",access?.canSeeInvoice),
    canSeeBalance:!eventIsGifted(event)&&pick("canSeeBalance",access?.canSeeBalance),
    canManageCaution:pick("canManageCaution",access?.canManageCaution),
    canSeeInstructions:pick("canSeeInstructions",access?.canSeeInstructions)
  };
}
function notificationWhere(user){
 const now=new Date(),aud=["ALL"];if(user?.role==="ADMIN")aud.push("ADMIN");if(user?.role==="INTERVENANT")aud.push("INTERVENANTS");if(user?.role==="VIEWER")aud.push("VIEWERS");
 return {startsAt:{lte:now},AND:[{OR:[{expiresAt:null},{expiresAt:{gt:now}}]},{OR:[{audience:{in:aud}},{targetUserId:user?.id||"__none__"}]},{reads:{none:{userId:user?.id||"__none__",dismissedAt:{not:null}}}}]};
}
async function addNotification(d){
  const notification=await prisma.appNotification.create({data:{title:String(d.title||"Notification").slice(0,140),message:String(d.message||"").slice(0,1200),type:["INFO","SUCCESS","WARNING","URGENT"].includes(d.type)?d.type:"INFO",source:d.source||"SYSTEM",audience:d.audience||"ADMIN",targetUserId:d.targetUserId||null,eventId:d.eventId||null,startsAt:d.startsAt?new Date(d.startsAt):new Date(),expiresAt:d.expiresAt?new Date(d.expiresAt):null}});
  sendPushForNotification(notification).catch(err=>console.error("Push Web notification :",err.message));
  sendNativePushForNotification(notification).catch(err=>console.error("Push Android FCM :",err.message));
  return notification;
}

async function familyPlanningNotificationUser(){
  try{
    const candidates=[];
    if(typeof FAMILY_PLANNING_EMAIL!=="undefined" && FAMILY_PLANNING_EMAIL){
      candidates.push({email:FAMILY_PLANNING_EMAIL});
    }
    candidates.push({firstName:{equals:"Lydie",mode:"insensitive"}});
    candidates.push({name:{contains:"Lydie",mode:"insensitive"}});
    return await prisma.user.findFirst({
      where:{active:true,OR:candidates},
      orderBy:{createdAt:"asc"}
    });
  }catch(err){
    console.warn("Recherche compte planning familial :",err.message);
    return null;
  }
}
async function notifyFamilyPlanningUser(data){
  const target=await familyPlanningNotificationUser();
  return addNotification({
    ...data,
    audience:target?"USER":"VIEWERS",
    targetUserId:target?.id||null
  });
}
function frDateShort(value){
  try{return new Date(value).toLocaleDateString("fr-FR",{day:"2-digit",month:"2-digit",year:"numeric"});}
  catch{return String(value||"");}
}
const VAPID_PUBLIC_KEY=String(process.env.VAPID_PUBLIC_KEY||"").trim();
const VAPID_PRIVATE_KEY=String(process.env.VAPID_PRIVATE_KEY||"").trim();
const VAPID_SUBJECT=String(process.env.VAPID_SUBJECT||"mailto:admin@locationphotobooth28.fr").trim();
function pushConfigured(){return Boolean(webpush&&VAPID_PUBLIC_KEY&&VAPID_PRIVATE_KEY);}
if(pushConfigured()){
  try{webpush.setVapidDetails(VAPID_SUBJECT,VAPID_PUBLIC_KEY,VAPID_PRIVATE_KEY);}catch(err){console.error("Configuration VAPID :",err.message);}
}
async function notificationRecipientUserIds(n){
  if(n.targetUserId)return [n.targetUserId];
  const where={active:true};
  if(n.audience==="ADMIN")where.role="ADMIN";
  else if(n.audience==="INTERVENANTS")where.role="INTERVENANT";
  else if(n.audience==="VIEWERS")where.role="VIEWER";
  const users=await prisma.user.findMany({where,select:{id:true}});
  return users.map(u=>u.id);
}
async function sendPushForNotification(n){
  if(!pushConfigured())return;
  const userIds=await notificationRecipientUserIds(n);
  if(!userIds.length)return;
  const subs=await prisma.pushSubscription.findMany({where:{active:true,userId:{in:userIds}}});
  await Promise.allSettled(subs.map(async s=>{
    const receiptToken=randomToken(24);
    const delivery=await prisma.pushDelivery.create({data:{notificationId:n.id,userId:s.userId,subscriptionId:s.id,receiptToken,deviceLabel:s.deviceLabel||null,status:"PENDING"}});
    const payload=JSON.stringify({title:n.title,message:n.message,eventId:n.eventId||null,notificationId:n.id,deliveryToken:receiptToken,url:n.eventId?`/?event=${encodeURIComponent(n.eventId)}`:"/"});
    try{
      await webpush.sendNotification({endpoint:s.endpoint,keys:{p256dh:s.p256dh,auth:s.auth}},payload,{TTL:3600,urgency:n.type==="URGENT"?"high":"normal"});
      await prisma.pushDelivery.update({where:{id:delivery.id},data:{status:"SENT",sentAt:new Date()}}).catch(()=>{});
    }catch(err){
      await prisma.pushDelivery.update({where:{id:delivery.id},data:{status:"FAILED",failedAt:new Date(),error:String(err?.message||"Échec Push").slice(0,500)}}).catch(()=>{});
      if(err?.statusCode===404||err?.statusCode===410){await prisma.pushSubscription.update({where:{endpoint:s.endpoint},data:{active:false}}).catch(()=>{});return;}
      throw err;
    }
  }));
}
const FIREBASE_SERVICE_ACCOUNT_FILE=String(process.env.FIREBASE_SERVICE_ACCOUNT_FILE||"/etc/secrets/firebase-service-account.json").trim();
let firebaseMessaging=null;
function nativePushConfigured(){
  if(firebaseMessaging)return true;
  if(!firebaseAdmin)return false;
  try{
    if(!firebaseAdmin.apps.length){
      if(!fs.existsSync(FIREBASE_SERVICE_ACCOUNT_FILE)){
        console.warn("Firebase Admin : fichier secret introuvable :",FIREBASE_SERVICE_ACCOUNT_FILE);
        return false;
      }
      const serviceAccount=JSON.parse(fs.readFileSync(FIREBASE_SERVICE_ACCOUNT_FILE,"utf8"));
      firebaseAdmin.initializeApp({credential:firebaseAdmin.credential.cert(serviceAccount)});
    }
    firebaseMessaging=firebaseAdmin.messaging();
    console.log("Firebase Admin FCM : configuré.");
    return true;
  }catch(err){
    console.error("Configuration Firebase Admin :",err.message);
    return false;
  }
}
async function sendNativePushForNotification(n){
  if(!nativePushConfigured())return;
  const userIds=await notificationRecipientUserIds(n);
  if(!userIds.length)return;
  const rows=await prisma.nativePushToken.findMany({where:{active:true,userId:{in:userIds}}});
  if(!rows.length)return;
  const unique=[];
  const byToken=new Map();
  for(const row of rows){if(!byToken.has(row.token)){byToken.set(row.token,row);unique.push(row.token);}}
  for(let i=0;i<unique.length;i+=500){
    const tokens=unique.slice(i,i+500);
    const result=await firebaseMessaging.sendEachForMulticast({
      tokens,
      data:{
  title:String(n.title||"LP28"),
  message:String(n.message||""),
  notificationId:String(n.id||""),
  eventId:String(n.eventId||""),
  source:String(n.source||"SYSTEM"),
  type:String(n.type||"INFO")
},
      // Data-only FCM : l'application Android construit elle-même la notification
      // avec title/message (BigTextStyle). Ne pas ajouter android.notification ici :
      // Android afficherait alors une notification système sans le contenu du payload data.
      android:{
        priority:"high"
      }
    });
    await Promise.allSettled(result.responses.map(async(resp,idx)=>{
      if(resp.success)return;
      const token=tokens[idx];
      const code=String(resp.error?.code||"");
      console.warn("FCM échec :",code,resp.error?.message||"");
      if(code==="messaging/registration-token-not-registered"||code==="messaging/invalid-registration-token"){
        await prisma.nativePushToken.updateMany({where:{token},data:{active:false}}).catch(()=>{});
      }
    }));
    console.log(`FCM LP28 : ${result.successCount}/${tokens.length} notification(s) envoyée(s).`);
  }
}

function allowedModulesForUser(u){
  if(u?.role==="ADMIN")return null;
  const p=permissionsObject(u);
  const defaults=u?.role==="INTERVENANT"
    ? ["dashboard","events","planning","materialPlanning"]
    : ["dashboard","planning"];
  return Array.isArray(p.allowedModules)?p.allowedModules:defaults;
}
function canViewModule(u,moduleId){
  if(u?.role==="ADMIN")return true;
  return allowedModulesForUser(u).includes(moduleId);
}
async function setAuthenticatedSession(req,user){
  req.session.admin=user.role==="ADMIN";
  req.session.userId=user.id;
  req.session.role=user.role;
}
async function trustedUserFromRequest(req){
  const raw=parseCookies(req)[TRUST_COOKIE]; if(!raw)return null;
  const row=await prisma.trustedDevice.findUnique({where:{tokenHash:sha256(raw)},include:{user:true}}).catch(()=>null);
  if(!row||row.expiresAt<=new Date()||!row.user.active||accountStatus(row.user)!=="ACTIVE")return null;
  await prisma.trustedDevice.update({where:{id:row.id},data:{lastUsedAt:new Date()}}).catch(()=>{});
  return row.user;
}
async function sessionUser(req){
  if(!req.session?.userId)return null;
  const u=await prisma.user.findUnique({where:{id:req.session.userId}}).catch(()=>null);
  if(!u||!u.active||accountStatus(u)!=="ACTIVE")return null;
  return u;
}
async function adminOnly(req,res,next){
  const u=await sessionUser(req);
  if(u?.role==="ADMIN"){req.currentUser=u;return next();}
  if(!req.session?.userId&&req.session?.admin===true)return next();
  return res.status(401).json({ok:false,message:"Non autorisé."});
}
async function userOnly(req,res,next){
  const u=await sessionUser(req);
  if(u){req.currentUser=u;return next();}
  if(!req.session?.userId&&req.session?.admin===true)return next();
  return res.status(401).json({ok:false,message:"Non autorisé."});
}
function requireEventAction(action){return async(req,res,next)=>{
  const u=await sessionUser(req);
  if(u?.role==="ADMIN"){req.currentUser=u;return next();}
  if(!req.session?.userId&&req.session?.admin===true)return next();
  if(!u)return res.status(401).json({ok:false,message:"Non autorisé."});
  const p=permissionsObject(u);
  const defaults=u.role==="INTERVENANT"?["view","navigate","share","start","complete"]:u.role==="VIEWER"?["view"]:[];
  const actions=Array.isArray(p.eventActions)?p.eventActions:defaults;
  if(!actions.includes(action))return res.status(403).json({ok:false,message:"Cette action n'est pas autorisée pour votre compte."});
  req.currentUser=u;return next();
};}
function moduleViewOnly(moduleId){
  return async(req,res,next)=>{
    const u=await sessionUser(req);
    if(!u)return res.status(401).json({ok:false,message:"Non autorisé."});
    if(!canViewModule(u,moduleId))return res.status(403).json({ok:false,message:"Ce module n'est pas autorisé pour ce compte."});
    req.currentUser=u; next();
  };
}
function anyModuleViewOnly(moduleIds){
  return async(req,res,next)=>{
    const u=await sessionUser(req);
    if(!u)return res.status(401).json({ok:false,message:"Non autorisé."});
    if(u.role!=="ADMIN"&&!moduleIds.some(id=>canViewModule(u,id)))return res.status(403).json({ok:false,message:"Accès non autorisé."});
    req.currentUser=u; next();
  };
}

const DEFAULT_ASSISTANCE_SETTINGS = {
  copilotUrl: "https://copilot.fotoshare.co/events",
  remoteDesktopUrl: "https://remotedesktop.google.com/access/",
  lumaboothDashboardUrl: "https://dash.lumabooth.com/admin",
  googleCalendarUrl: "https://calendar.google.com/",
  googleDriveUrl: "https://drive.google.com/",
  supportPhone: "",
  whatsappUrl: "",
  googleReviewUrl: ""
};

async function ensureV82Settings(){
  for(const [key,value] of Object.entries(DEFAULT_ASSISTANCE_SETTINGS)){
    await prisma.appSetting.upsert({where:{key},update:{},create:{key,value}});
  }
}

function appBaseUrl(req) {
  return (process.env.APP_URL || `${req.protocol}://${req.get("host")}`).replace(/\/$/, "");
}

function eventRangeFromInput(date, time, pickupDate, pickupTime) {
  const start = new Date(`${date}T${time || "00:00"}:00`);
  const endDate = pickupDate || date;
  let end = new Date(`${endDate}T${pickupTime || "23:59"}:00`);
  if (end < start) end = new Date(new Date(end).setDate(end.getDate() + 1));
  return { start, end };
}

function eventRangeFromRecord(event) {
  const date = event.eventDate.toISOString().slice(0,10);
  const pickupDate = event.pickupDate
    ? event.pickupDate.toISOString().slice(0,10)
    : date;
  return eventRangeFromInput(
    date,
    event.installTime || "00:00",
    pickupDate,
    event.pickupTime || "23:59"
  );
}

function rangesOverlap(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

function defaultPreparation(materialNames = []) {
  const names = Array.isArray(materialNames) ? materialNames : [];
  return {
    materialChecked: false,
    paperChecked: false,
    cablesChecked: false,
    powerChecked: false,
    qrChecked: false,
    contractChecked: false,
    frameChecked: false,
    loaded: false,
    departed: false,
    returned: false,
    selectedMaterials: names
  };
}

const PHOTOBOOTHS = [
  "Borne Photobooth Miroir Lola",
  "Borne Photobooth Nina",
  "Borne Photobooth Gabin"
];

function plannedPrints(materialNames, customPrintCount = 0){
  for(const name of materialNames || []){
    if(name === "Forfait impressions personnalisé"){
      return Math.max(Number(customPrintCount || 0), 0);
    }

    const m = String(name).match(
      /Forfait\s+(\d+)\s+impressions/i
    );

    if(m){
      return Number(m[1]);
    }
  }

  return 0;
}

function requestedQuantityForMaterial(name, sceneJets){
  if(name === "Location Kit Jet d'Ã©tincelle" && sceneJets?.enabled){
    return Math.min(Math.max(Number(sceneJets.boxes || 1),1),12);
  }
  return 1;
}

async function findMaterialConflicts({
  date,time,pickupDate,pickupTime,materialNames,sceneJets,excludeEventId=null
}){
  const selected=[...new Set(
  (Array.isArray(materialNames)?materialNames:[])
    .map(String)
    .filter(Boolean)
)];
  if(!date || selected.length===0) return [];

  const requestedRange=eventRangeFromInput(date,time,pickupDate,pickupTime);

  const materials=await prisma.material.findMany({
    where:{name:{in:selected},active:true}
  });

  const blocking=materials.filter(m=>m.blocksPlanning);
  if(blocking.length===0) return [];

  const allUnavailabilities = await prisma.materialUnavailability.findMany({
  where:{
    materialId:{
      in:blocking.map(m=>m.id)
    },
    status:"ACTIVE"
  },
  orderBy:{
    startAt:"asc"
  }
});

const unavailabilities = allUnavailabilities.filter(u =>
  rangesOverlap(
    requestedRange.start,
    requestedRange.end,
    new Date(u.startAt),
    new Date(u.endAt)
  )
);

  const candidates=await prisma.event.findMany({
    where:{
      archived:false,
      bookingStatus:{in:["OPTION","CONFIRMED"]},
      ...(excludeEventId?{id:{not:excludeEventId}}:{})
    },
    include:{materials:{include:{material:true}}}
  });

  const conflicts=[];

  for(const material of blocking){
    const requestedQty=requestedQuantityForMaterial(material.name,sceneJets);
    let alreadyReserved=0;
    const reservations=[];
    const materialUnavailabilities = unavailabilities.filter(
  u=>u.materialId===material.id
);

    for(const event of candidates){
      const range=eventRangeFromRecord(event);
      if(!rangesOverlap(requestedRange.start,requestedRange.end,range.start,range.end)) continue;

      const link=event.materials.find(x=>x.materialId===material.id || x.material?.name===material.name);
      if(!link) continue;

      let qty=Number(link.quantity||1);
      if(material.name==="Location Kit Jet d'Ã©tincelle" && event.sceneJets?.enabled){
        qty=Math.min(Math.max(Number(event.sceneJets.boxes||1),1),12);
      }

      alreadyReserved+=qty;
      reservations.push({
        eventId:event.id,
        eventName:event.name,
        quantity:qty,
        date:event.eventDate.toISOString().slice(0,10),
        pickupDate:event.pickupDate?.toISOString().slice(0,10)||null
      });
    }
if(materialUnavailabilities.length){
  conflicts.push({
    material: material.name,
    capacity: material.capacity,
    alreadyReserved,
    requested: requestedQty,
    available: 0,
    unavailable: true,
    reservations,
    unavailabilities: materialUnavailabilities.map(u => ({
      id: u.id,
      startAt: u.startAt,
      endAt: u.endAt,
      reason: u.reason,
      notes: String(u.notes||"").startsWith("FAMILY_PLANNING|") ? "CONFIDENTIEL" : u.notes,
      confidential: String(u.notes||"").startsWith("FAMILY_PLANNING|"),
      status: u.status
    }))
  });

  continue;
}
    if(alreadyReserved + requestedQty > material.capacity){
      conflicts.push({
        material:material.name,
        capacity:material.capacity,
        alreadyReserved,
        requested:requestedQty,
        available:Math.max(material.capacity-alreadyReserved,0),
        reservations
      });
    }
  }

  return conflicts;
}

async function choosePrinterForEvent({
  date,time,pickupDate,pickupTime,planned,excludeEventId=null,currentPrinterId=null,requestedPrinterId=null
}){
  if(!planned) return {printer:null,warning:null};

  const requestedRange=eventRangeFromInput(date,time,pickupDate,pickupTime);
  const printers=await prisma.printer.findMany({
    where:{active:true},
    orderBy:[{remainingPrints:"desc"},{name:"asc"}]
  });

  const overlapping=await prisma.event.findMany({
    where:{
      archived:false,
      bookingStatus:{in:["OPTION","CONFIRMED"]},
      printerId:{not:null},
      ...(excludeEventId?{id:{not:excludeEventId}}:{})
    }
  });

  const occupied=new Set();
  for(const e of overlapping){
    const range=eventRangeFromRecord(e);
    if(rangesOverlap(requestedRange.start,requestedRange.end,range.start,range.end) && e.printerId){
      occupied.add(e.printerId);
    }
  }

  if(requestedPrinterId){
    const chosen=printers.find(p=>p.id===requestedPrinterId);
    if(!chosen)return {printer:null,warning:"Imprimante sélectionnée inexistante ou désactivée."};
    if(occupied.has(chosen.id))return {printer:null,warning:`L'imprimante ${chosen.name} est déjà affectée à une prestation sur ce créneau. Vérifie les heures de pose et de reprise.`};
    return {printer:chosen,warning:chosen.remainingPrints<planned?`Prévoir du papier : ${chosen.name} dispose de ${chosen.remainingPrints} tirages pour ${planned} prévus.`:null};
  }
  if(currentPrinterId && !occupied.has(currentPrinterId)){
    const current=printers.find(p=>p.id===currentPrinterId);
    if(current){
      return {
        printer:current,
        warning:current.remainingPrints < planned
          ? `PrÃ©voir un remplacement de papier : ${current.remainingPrints} tirages restants pour ${planned} prÃ©vus.`
          : null
      };
    }
  }

  const free=printers.filter(p=>!occupied.has(p.id));
  if(!free.length){
    return {printer:null,warning:"Aucune imprimante n'est disponible sur cette pÃ©riode."};
  }

  const enough=free.filter(p=>p.remainingPrints>=planned).sort((a,b)=>a.remainingPrints-b.remainingPrints);
  const printer=enough[0] || free[0];

  return {
    printer,
    warning:printer.remainingPrints < planned
      ? `Papier insuffisant actuellement dans ${printer.name} : ${printer.remainingPrints} restants pour ${planned} prÃ©vus.`
      : null
  };
}



// ======================================================
// LUMABOOTH - LIEN UNIQUE PAR EVENEMENT
// ======================================================
app.get("/api/lumabooth/event/:token", async (req,res)=>{
  try{
    const event = await prisma.event.findFirst({
      where:{organizerToken:req.params.token}
    });

    if(!event){
      console.warn("LUMABOOTH EVENT : token inconnu", req.params.token);
      return res
        .status(404)
        .type("text/plain")
        .send("LP28 LumaBooth event not found");
    }

    const eventType = String(req.query.event_type || "").trim();
    const sourcePath = String(req.query.param1 || "").trim();
    const fotoshareUrl = String(req.query.param2 || "").trim();
    const kind = String(req.query.param3 || "").trim().toLowerCase();
    const album = String(req.query.param4 || "").trim();

    console.log("================ LUMABOOTH EVENT ================");
    console.log(JSON.stringify({
      receivedAt:new Date().toISOString(),
      eventId:event.id,
      eventName:event.name,
      eventType,
      sourcePath,
      fotoshareUrl,
      kind,
      album
    },null,2));
    console.log("==================================================");

    // Les événements de session sont seulement journalisés.
    if(eventType !== "file_upload"){
      return res
        .status(200)
        .type("text/plain")
        .send("LP28 LumaBooth event OK");
    }

    if(kind !== "original" && kind !== "print" && kind !== "animated"){
      console.log("LUMABOOTH EVENT : type de média ignoré =", kind);
      return res
        .status(200)
        .type("text/plain")
        .send("LP28 LumaBooth media ignored");
    }

    if(!fotoshareUrl){
      console.warn("LUMABOOTH EVENT : URL FotoShare absente.");
      return res
        .status(200)
        .type("text/plain")
        .send("LP28 LumaBooth missing FotoShare URL");
    }

    if(/license-error/i.test(fotoshareUrl)){
      console.warn(
        "LUMABOOTH EVENT : FotoShare en mode démo/licence, import impossible :",
        fotoshareUrl
      );
      return res
        .status(200)
        .type("text/plain")
        .send("LP28 LumaBooth FotoShare license error");
    }

    const originalName =
      path.basename(sourcePath.replace(/\\/g,"/")) ||
      `lumabooth-${Date.now()}.jpg`;

    const uploadedBy =
      kind === "print"
        ? "LUMABOOTH_PRINT"
        : kind === "animated"
          ? "LUMABOOTH_ANIMATED"
          : "LUMABOOTH_ORIGINAL";

    const existing = await prisma.memoryMedia.findFirst({
      where:{
        eventId:event.id,
        originalName,
        uploadedBy,
        deletedAt:null
      }
    });

    if(existing){
      console.log(
        "LUMABOOTH EVENT : doublon ignoré :",
        originalName,
        uploadedBy
      );

      return res
        .status(200)
        .type("text/plain")
        .send("LP28 LumaBooth duplicate ignored");
    }

    const fotoshareResponse = await fetch(fotoshareUrl,{
      redirect:"follow",
      headers:{
        "User-Agent":"LP28-LumaBooth/1.0",
        "Accept":"text/html,image/*,*/*;q=0.8"
      }
    });

    if(!fotoshareResponse.ok){
      console.warn(
        "LUMABOOTH EVENT : ouverture FotoShare impossible :",
        fotoshareResponse.status,
        fotoshareUrl
      );

      return res
        .status(200)
        .type("text/plain")
        .send(`LP28 FotoShare HTTP ${fotoshareResponse.status}`);
    }

    let imageResponse = fotoshareResponse;
    let mimeType =
      String(fotoshareResponse.headers.get("content-type") || "")
        .split(";")[0]
        .trim()
        .toLowerCase();

    // /i/<hash> est une page HTML FotoShare. On récupère l'image CDN
    // publiée dans og:image. C'est le fichier réellement affiché par FotoShare.
    if(mimeType === "text/html" || mimeType === "application/xhtml+xml"){
      const html = await fotoshareResponse.text();

      const ogMatch =
        html.match(
          /<meta\s+[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["'][^>]*>/i
        ) ||
        html.match(
          /<meta\s+[^>]*content=["']([^"']+)["'][^>]*property=["']og:image["'][^>]*>/i
        );

      let cdnUrl = ogMatch?.[1] || "";

      if(cdnUrl){
        cdnUrl = cdnUrl
          .replace(/&amp;/g,"&")
          .replace(/&#x2F;/gi,"/")
          .trim();
      }

      if(!cdnUrl || !/^https:\/\//i.test(cdnUrl)){
        console.warn(
          "LUMABOOTH EVENT : og:image FotoShare introuvable :",
          fotoshareUrl
        );

        return res
          .status(200)
          .type("text/plain")
          .send("LP28 FotoShare og:image not found");
      }

      console.log("LUMABOOTH EVENT : image CDN =", cdnUrl);

      imageResponse = await fetch(cdnUrl,{
        redirect:"follow",
        headers:{
          "User-Agent":"LP28-LumaBooth/1.0",
          "Accept":"image/*,*/*;q=0.8",
          "Referer":fotoshareUrl
        }
      });

      if(!imageResponse.ok){
        console.warn(
          "LUMABOOTH EVENT : téléchargement CDN impossible :",
          imageResponse.status,
          cdnUrl
        );

        return res
          .status(200)
          .type("text/plain")
          .send(`LP28 FotoShare CDN HTTP ${imageResponse.status}`);
      }

      mimeType =
        String(imageResponse.headers.get("content-type") || "")
          .split(";")[0]
          .trim()
          .toLowerCase();
    }

    if(!mimeType.startsWith("image/")){
      console.warn(
        "LUMABOOTH EVENT : la ressource finale n'est pas une image :",
        mimeType || "(content-type absent)",
        imageResponse.url
      );

      return res
        .status(200)
        .type("text/plain")
        .send("LP28 FotoShare final response is not an image");
    }

    const arrayBuffer = await imageResponse.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    if(!buffer.length || buffer.length > 25*1024*1024){
      console.warn(
        "LUMABOOTH EVENT : taille image invalide :",
        buffer.length
      );

      return res
        .status(200)
        .type("text/plain")
        .send("LP28 invalid image size");
    }

    const extByMime = {
      "image/jpeg":".jpg",
      "image/png":".png",
      "image/webp":".webp",
      "image/gif":".gif",
      "image/heic":".heic",
      "image/heif":".heif"
    };

    const ext =
      extByMime[mimeType] ||
      path.extname(originalName).toLowerCase() ||
      ".jpg";

    const fileName =
      `${Date.now()}-${crypto.randomBytes(10).toString("hex")}${ext}`;

    // Google Drive est le stockage définitif des imports LumaBooth.
    // Le fichier temporaire n'existe que le temps de l'envoi vers Drive.
    const tempPath =
      path.join(MEMORIES_DIR,fileName);

    fs.writeFileSync(tempPath,buffer);

    try{
      const driveFile =
        await googleService.uploadMemoryToDrive(
          req,
          event,
          {
            path:tempPath,
            filename:fileName,
            originalname:originalName,
            mimetype:mimeType,
            size:buffer.length
          }
        );

      const media = await prisma.memoryMedia.create({
        data:{
          eventId:event.id,
          fileName,
          originalName,
          mimeType,
          sizeBytes:buffer.length,
          mediaType:"PHOTO",
          status:"VISIBLE",
          uploadedBy,
          driveFileId:driveFile.id,
          driveUrl:
            driveFile.webViewLink ||
            driveFile.webContentLink ||
            null,
          storageType:"DRIVE"
        }
      });

      console.log(
        `LUMABOOTH IMPORT DRIVE OK : ${event.name} / ${kind} / ${media.id} / ${driveFile.id}`
      );

    }finally{
      try{
        if(fs.existsSync(tempPath)){
          fs.unlinkSync(tempPath);
        }
      }catch(err){
        console.warn(
          "LUMABOOTH EVENT : suppression temporaire impossible :",
          err.message
        );
      }
    }

    return res
      .status(200)
      .type("text/plain")
      .send("LP28 LumaBooth import OK");

  }catch(err){
    console.error("LUMABOOTH EVENT ERROR :",err);

    return res
      .status(500)
      .type("text/plain")
      .send("LP28 LumaBooth event ERROR");
  }
});


// ======================================================
// LP28 BOOTH AGENT API V1
// ======================================================
// Authentification : Authorization: Bearer <BOOTH_AGENT_API_KEY>
// Le secret doit être défini dans Render et dans chaque Booth Agent.
const boothAgentUpload = multer({
  storage: memoriesStorage,
  limits:{fileSize:25*1024*1024,files:1},
  fileFilter:(req,file,cb)=>{
    const ok=["image/jpeg","image/png","image/webp","image/heic","image/heif","image/gif"].includes(file.mimetype);
    cb(ok?null:new Error("Format image non autorisé."),ok);
  }
});

function boothAgentOnly(req,res,next){
  const expected=String(process.env.BOOTH_AGENT_API_KEY||"").trim();
  const auth=String(req.get("authorization")||"");
  const supplied=auth.replace(/^Bearer\s+/i,"").trim();

  if(!expected){
    return res.status(503).json({ok:false,message:"Booth Agent API non configurée."});
  }

  const a=Buffer.from(supplied);
  const b=Buffer.from(expected);
  if(a.length!==b.length || !crypto.timingSafeEqual(a,b)){
    return res.status(401).json({ok:false,message:"Clé Booth Agent invalide."});
  }
  next();
}

function boothAgentDedupKey(eventId,sha256){
  return `boothAgentFile:${eventId}:${sha256}`;
}

app.get("/api/booth-agent/ping",boothAgentOnly,(req,res)=>{
  res.json({ok:true,service:"LP28 Booth Agent API",version:1});
});

function isDatabaseUnavailable(err){
  return err?.code==="P1001" || err?.meta?.driverAdapterError?.cause?.kind==="DatabaseNotReachable";
}
function sendTemporaryDatabaseUnavailable(res,context,err){
  console.error(`${context} - base de données temporairement indisponible :`,err?.code||err?.message||err);
  return res.status(503).json({ok:false,temporary:true,retry:true,message:"Base de données temporairement indisponible. Nouvelle tentative automatique conseillée."});
}

app.get("/api/booth-agent/events",boothAgentOnly,async(req,res)=>{
  try{
    const events=await prisma.event.findMany({
      where:{archived:false},
      orderBy:{eventDate:"asc"},
      select:{id:true,name:true,eventDate:true,address:true,portalEnabled:true}
    });
    res.json({ok:true,events});
  }catch(err){
    if(isDatabaseUnavailable(err))return sendTemporaryDatabaseUnavailable(res,"BOOTH EVENTS",err);
    console.error("BOOTH EVENTS ERROR :",err);
    res.status(500).json({ok:false,message:"Lecture des événements impossible."});
  }
});

app.post(
  "/api/booth-agent/upload",
  boothAgentOnly,
  boothAgentUpload.single("file"),
  async(req,res)=>{
    const f=req.file;
    if(!f)return res.status(400).json({ok:false,message:"Fichier manquant."});

    try{
      const eventId=String(req.body?.eventId||"").trim();
      const kind=String(req.body?.kind||"").trim().toLowerCase();
      const declaredHash=String(req.body?.sha256||"").trim().toLowerCase();
      const boothName=String(req.body?.boothName||"").trim().slice(0,100);

      if(!eventId || !["original","print","animated"].includes(kind)){
        return res.status(400).json({ok:false,message:"eventId ou kind invalide."});
      }

      const event=await prisma.event.findUnique({where:{id:eventId}});
      if(!event)return res.status(404).json({ok:false,message:"Événement introuvable."});

      const actualHash=crypto.createHash("sha256").update(fs.readFileSync(f.path)).digest("hex");
      if(declaredHash && declaredHash!==actualHash){
        return res.status(400).json({ok:false,message:"Empreinte SHA-256 incorrecte."});
      }

      const dedupKey=boothAgentDedupKey(event.id,actualHash);
      const existing=await prisma.appSetting.findUnique({where:{key:dedupKey}});
      if(existing){
        return res.json({ok:true,duplicate:true,sha256:actualHash});
      }

      const driveFile=await googleService.uploadMemoryToDrive(req,event,f);
      let media;
      try{
        media=await prisma.memoryMedia.create({
          data:{
            eventId:event.id,
            fileName:f.filename,
            originalName:f.originalname,
            mimeType:f.mimetype,
            sizeBytes:f.size,
            mediaType:"PHOTO",
            status:"VISIBLE",
            uploadedBy:
              kind==="original"
                ? "LUMABOOTH_ORIGINAL"
                : kind==="animated"
                  ? "LUMABOOTH_ANIMATED"
                  : "LUMABOOTH_PRINT",
            driveFileId:driveFile.id,
            driveUrl:driveFile.webViewLink||driveFile.webContentLink||null,
            storageType:"DRIVE"
          }
        });

        await prisma.appSetting.create({
          data:{key:dedupKey,value:JSON.stringify({mediaId:media.id,boothName,kind,at:new Date().toISOString()})}
        });
      }catch(err){
        try{await googleService.deleteMemoryFromDrive(req,driveFile.id)}catch{}
        throw err;
      }

      console.log(`BOOTH AGENT IMPORT OK : ${event.name} / ${boothName||"borne"} / ${kind} / ${media.id}`);
      return res.json({ok:true,duplicate:false,mediaId:media.id,sha256:actualHash});
    }catch(err){
      console.error("BOOTH AGENT UPLOAD ERROR :",err);
      return res.status(500).json({ok:false,message:"Import Booth Agent impossible."});
    }finally{
      if(f?.path)fs.unlink(f.path,()=>{});
    }
  }
);


// ======================================================
// LP28 BOOTH SUPERVISION V2
// ======================================================
function boothStatusKey(boothName){
  const safe=String(boothName||"").trim().toUpperCase().replace(/[^A-Z0-9_-]+/g,"_").slice(0,50);
  return `boothStatus:${safe}`;
}


function normalizeLp28PrinterStatus(p){
  if(!p||typeof p!=="object")return null;
  const severity=String(p.statusSeverity||"").trim().toUpperCase();
  const color=String(p.statusColor||"").trim().toUpperCase();
  return {
    model:String(p.model||"").slice(0,100),
    name:String(p.name||"").slice(0,100)||null,
    serialNumber:String(p.serialNumber||"").slice(0,150),
    portName:String(p.portName||"").slice(0,50),
    queueName:String(p.queueName||"").slice(0,150),
    pnpStatus:String(p.pnpStatus||"").slice(0,50),
    workOffline:p.workOffline===null||typeof p.workOffline==="undefined"?null:Boolean(p.workOffline),
    present:Boolean(p.present),
    rawStatus:String(p.rawStatus||"").slice(0,100)||null,
    statusSeverity:["OK","INFO","PRINTING","WARNING","ERROR","OFFLINE"].includes(severity)?severity:null,
    statusLabel:String(p.statusLabel||"").slice(0,160)||null,
    statusColor:["GREEN","BLUE","ORANGE","RED","GRAY"].includes(color)?color:null,
    statusFresh:p.statusFresh===null||typeof p.statusFresh==="undefined"?null:Boolean(p.statusFresh),
    statusAgeSeconds:Number.isFinite(Number(p.statusAgeSeconds))?Math.max(0,Number(p.statusAgeSeconds)):null,
    source:String(p.source||p.mediaSource||"").slice(0,50)||null,
    hfpRunning:p.hfpRunning===null||typeof p.hfpRunning==="undefined"?null:Boolean(p.hfpRunning),
    firmwareVersion:String(p.firmwareVersion||"").slice(0,80)||null,
    colorDataVersion:String(p.colorDataVersion||"").slice(0,120)||null,
    lifeCounter:Number.isFinite(Number(p.lifeCounter))?Number(p.lifeCounter):null,
    mediaFormat:String(p.mediaFormat||"").slice(0,50)||null,
    mediaRemaining:Number.isFinite(Number(p.mediaRemaining))?Number(p.mediaRemaining):null,
    mediaCapacity:Number.isFinite(Number(p.mediaCapacity))?Number(p.mediaCapacity):null,
    mediaPercent:Number.isFinite(Number(p.mediaPercent))?Math.max(0,Math.min(100,Number(p.mediaPercent))):null,
    mediaSource:String(p.mediaSource||p.source||"").slice(0,50)||null,
    mediaReadAt:p.mediaReadAt?String(p.mediaReadAt).slice(0,80):null,
    statusReadAt:p.statusReadAt?String(p.statusReadAt).slice(0,80):null
  };
}
function lp28PrinterIsNormal(p){
  const raw=String(p?.rawStatus||"").toUpperCase();
  const sev=String(p?.statusSeverity||"").toUpperCase();
  return raw==="STATUS_OK" || raw==="WINDOWS_PRESENT" || sev==="OK" || sev==="PRINTING" || sev==="INFO";
}

function boothControlKey(boothName){
  const safe=String(boothName||"").trim().toUpperCase().replace(/[^A-Z0-9_-]+/g,"_").slice(0,50);
  return `boothControl:${safe}`;
}
function defaultBoothControl(){return {display:{enabled:false,locked:false,opacity:80},powerClient:{enabled:false,powerAt:null,visible:false,locked:false,opacity:90,updatedAt:null},lockScreen:{enabled:false,lockAt:"",unlockAt:"",pin:"2828",locked:false,updatedAt:null},command:null};}
async function readBoothControl(boothName){
  const row=await prisma.appSetting.findUnique({where:{key:boothControlKey(boothName)}}).catch(()=>null);
  if(!row)return defaultBoothControl();
  try{const p=JSON.parse(row.value||"{}");return {display:{enabled:Boolean(p?.display?.enabled),locked:Boolean(p?.display?.locked),opacity:Math.max(20,Math.min(100,Number(p?.display?.opacity)||80))},powerClient:{enabled:Boolean(p?.powerClient?.enabled),powerAt:p?.powerClient?.powerAt||null,visible:Boolean(p?.powerClient?.visible),locked:Boolean(p?.powerClient?.locked),opacity:Math.max(25,Math.min(100,Number(p?.powerClient?.opacity)||90)),updatedAt:p?.powerClient?.updatedAt||null},lockScreen:{enabled:Boolean(p?.lockScreen?.enabled),lockAt:String(p?.lockScreen?.lockAt||""),unlockAt:String(p?.lockScreen?.unlockAt||""),pin:/^\d{4}$/.test(String(p?.lockScreen?.pin||""))?String(p.lockScreen.pin):"2828",locked:Boolean(p?.lockScreen?.locked),updatedAt:p?.lockScreen?.updatedAt||null},command:p?.command||null};}catch{return defaultBoothControl()}
}
async function writeBoothControl(boothName,value){await prisma.appSetting.upsert({where:{key:boothControlKey(boothName)},update:{value:JSON.stringify(value)},create:{key:boothControlKey(boothName),value:JSON.stringify(value)}});}
app.get("/api/booth-agent/control",boothAgentOnly,async(req,res)=>{const boothName=String(req.query?.boothName||"").trim().toUpperCase();if(!["LOLA","NINA","GABIN"].includes(boothName))return res.status(400).json({ok:false,message:"Borne invalide."});const control=await readBoothControl(boothName);res.json({ok:true,...control});});
app.post("/api/booth-agent/control/ack",boothAgentOnly,async(req,res)=>{const boothName=String(req.body?.boothName||"").trim().toUpperCase();const commandId=String(req.body?.commandId||"").trim();const status=String(req.body?.status||"ACK").trim().slice(0,40);if(!["LOLA","NINA","GABIN"].includes(boothName)||!commandId)return res.status(400).json({ok:false,message:"Accusé invalide."});const control=await readBoothControl(boothName);if(control.command?.id===commandId){control.command={...control.command,status,ackAt:new Date().toISOString()};await writeBoothControl(boothName,control)}res.json({ok:true});});
app.post("/api/admin/booths/:boothName/command",adminOnly,async(req,res)=>{const boothName=String(req.params.boothName||"").trim().toUpperCase();const command=String(req.body?.command||"").trim().toUpperCase();if(!["LOLA","NINA","GABIN"].includes(boothName))return res.status(400).json({ok:false,message:"Borne invalide."});if(!["RESTART","SHUTDOWN","POWER_SCHEDULE","POWER_SHOW","POWER_HIDE","POWER_SETTINGS"].includes(command))return res.status(400).json({ok:false,message:"Commande invalide."});const control=await readBoothControl(boothName);control.powerClient=control.powerClient||{enabled:false,powerAt:null,visible:false,locked:false,opacity:90,updatedAt:null};let powerAt=null;if(command==="POWER_SCHEDULE"){const parsed=new Date(String(req.body?.powerAt||""));if(Number.isNaN(parsed.getTime()))return res.status(400).json({ok:false,message:"Date/heure Power invalide."});powerAt=parsed.toISOString();control.powerClient={...control.powerClient,enabled:true,powerAt,visible:false,updatedAt:new Date().toISOString()};}else if(command==="POWER_SHOW"){control.powerClient={...control.powerClient,enabled:true,visible:true,updatedAt:new Date().toISOString()};}else if(command==="POWER_HIDE"){control.powerClient={...control.powerClient,enabled:false,powerAt:null,visible:false,updatedAt:new Date().toISOString()};}else if(command==="POWER_SETTINGS"){if(req.body?.locked!==undefined)control.powerClient.locked=Boolean(req.body.locked);if(req.body?.opacity!==undefined)control.powerClient.opacity=Math.max(25,Math.min(100,Number(req.body.opacity)||90));control.powerClient.updatedAt=new Date().toISOString();}control.command={id:crypto.randomUUID(),type:command,status:"PENDING",createdAt:new Date().toISOString(),...(powerAt?{powerAt}:{})};await writeBoothControl(boothName,control);res.json({ok:true,command:control.command});});

app.post("/api/admin/booths/:boothName/lock",adminOnly,async(req,res)=>{
  const boothName=String(req.params.boothName||"").trim().toUpperCase();
  if(!["LOLA","NINA","GABIN"].includes(boothName))return res.status(400).json({ok:false,message:"Borne invalide."});
  const control=await readBoothControl(boothName);
  control.lockScreen=control.lockScreen||{enabled:false,lockAt:"",unlockAt:"",pin:"2828",locked:false,updatedAt:null};
  const action=String(req.body?.action||"SETTINGS").toUpperCase();
  const validTime=v=>v===""||/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v);
  if(action==="SETTINGS"){
    const lockAt=String(req.body?.lockAt||"").trim(),unlockAt=String(req.body?.unlockAt||"").trim(),pin=String(req.body?.pin||"").trim();
    if(!validTime(lockAt)||!validTime(unlockAt))return res.status(400).json({ok:false,message:"Horaire invalide (HH:mm)."});
    if(pin && !/^\d{4}$/.test(pin))return res.status(400).json({ok:false,message:"Le PIN doit contenir exactement 4 chiffres."});
    control.lockScreen={...control.lockScreen,enabled:Boolean(lockAt||unlockAt),lockAt,unlockAt,...(pin?{pin}:{}),updatedAt:new Date().toISOString()};
  }else if(action==="LOCK_NOW"||action==="UNLOCK_NOW"){
    const locked=action==="LOCK_NOW";control.lockScreen={...control.lockScreen,locked,updatedAt:new Date().toISOString()};
    control.command={id:crypto.randomUUID(),type:action,status:"PENDING",createdAt:new Date().toISOString()};
  }else return res.status(400).json({ok:false,message:"Action invalide."});
  await writeBoothControl(boothName,control);
  res.json({ok:true,lockScreen:{enabled:control.lockScreen.enabled,lockAt:control.lockScreen.lockAt,unlockAt:control.lockScreen.unlockAt,locked:control.lockScreen.locked,pinConfigured:Boolean(control.lockScreen.pin),updatedAt:control.lockScreen.updatedAt},command:control.command||null});
});
app.post("/api/admin/booths/:boothName/display",adminOnly,async(req,res)=>{const boothName=String(req.params.boothName||"").trim().toUpperCase();if(!["LOLA","NINA","GABIN"].includes(boothName))return res.status(400).json({ok:false,message:"Borne invalide."});const control=await readBoothControl(boothName);control.display={enabled:Boolean(req.body?.enabled),locked:Boolean(req.body?.locked),opacity:Math.max(20,Math.min(100,Number(req.body?.opacity)||80))};await writeBoothControl(boothName,control);res.json({ok:true,display:control.display});});
app.post("/api/booth-agent/printer-status",boothAgentOnly,async(req,res)=>{
  try{
    const boothName=String(req.body?.boothName||"").trim().toUpperCase();
    if(!["LOLA","NINA","GABIN"].includes(boothName))return res.status(400).json({ok:false,message:"Borne invalide."});
    const printer=normalizeLp28PrinterStatus(req.body?.printer);
    if(!printer)return res.status(400).json({ok:false,message:"Télémetrie imprimante manquante."});

    const key=boothStatusKey(boothName);
    const previousRow=await prisma.appSetting.findUnique({where:{key}}).catch(()=>null);
    let previous={boothName};
    try{if(previousRow?.value)previous=JSON.parse(previousRow.value||"{}")}catch{}
    const previousPrinter=previous?.printer||null;
    const nowIso=new Date().toISOString();
    const payload={
      ...previous,
      boothName,
      eventId:previous?.eventId||String(req.body?.eventId||"").trim()||null,
      eventName:previous?.eventName||String(req.body?.eventName||"").trim().slice(0,200)||null,
      printer,
      printerAgentVersion:String(req.body?.agentVersion||"").slice(0,40)||null,
      printerLastSeen:nowIso
    };
    await prisma.appSetting.upsert({where:{key},update:{value:JSON.stringify(payload)},create:{key,value:JSON.stringify(payload)}});

    const oldRaw=String(previousPrinter?.rawStatus||"").toUpperCase();
    const newRaw=String(printer.rawStatus||"").toUpperCase();
    const changed=oldRaw!==newRaw || String(previousPrinter?.statusSeverity||"")!==String(printer.statusSeverity||"");
    const fresh=printer.statusFresh!==false;
    if(changed&&fresh&&newRaw){
      if(!lp28PrinterIsNormal(printer)){
        const type=printer.statusSeverity==="ERROR"?"URGENT":"WARNING";
        const icon=printer.statusSeverity==="ERROR"?"🔴":"🟠";
        const remaining=printer.mediaRemaining!=null?" · "+printer.mediaRemaining+" tirage(s) restant(s)":"";
        await addNotification({
          title:icon+" Imprimante "+boothName+" — "+(printer.statusLabel||newRaw),
          message:boothName+" · "+(printer.model||"Imprimante")+" · "+newRaw+remaining,
          type,source:"PRINTER_SUPERVISION",audience:"ADMIN",eventId:payload.eventId||null
        }).catch(err=>console.error("PRINTER ALERT NOTIFICATION :",err));
      }else if(oldRaw&&!lp28PrinterIsNormal(previousPrinter)){
        await addNotification({
          title:"🟢 Imprimante "+boothName+" rétablie",
          message:boothName+" · "+(printer.model||"Imprimante")+" · "+newRaw,
          type:"SUCCESS",source:"PRINTER_RECOVERED",audience:"ADMIN",eventId:payload.eventId||null
        }).catch(err=>console.error("PRINTER RECOVERY NOTIFICATION :",err));
      }
    }
    res.json({ok:true,boothName,printerLastSeen:nowIso});
  }catch(err){
    if(isDatabaseUnavailable(err))return sendTemporaryDatabaseUnavailable(res,"PRINTER STATUS",err);
    console.error("PRINTER STATUS ERROR :",err);
    res.status(500).json({ok:false,message:"Supervision imprimante impossible."});
  }
});


// V8.6.1 - Historique imprimante par borne/evenement + derniere mesure persistante
function boothPrinterHistoryKey(boothName){return `boothPrinterHistory:${String(boothName||"").trim().toUpperCase()}`;}
async function readBoothPrinterHistory(boothName){
  const row=await prisma.appSetting.findUnique({where:{key:boothPrinterHistoryKey(boothName)}}).catch(()=>null);
  if(!row?.value)return [];
  try{const v=JSON.parse(row.value);return Array.isArray(v)?v:[]}catch{return []}
}
async function writeBoothPrinterHistory(boothName,items){
  const key=boothPrinterHistoryKey(boothName); const value=JSON.stringify((items||[]).slice(0,150));
  await prisma.appSetting.upsert({where:{key},update:{value},create:{key,value}});
}
async function updateBoothPrinterHistory(boothName,payload,previous){
  const printer=payload?.printer; if(!printer || printer.mediaRemaining==null)return;
  const history=await readBoothPrinterHistory(boothName);
  const nowIso=new Date().toISOString();
  const eventId=payload.eventId||null; const eventName=payload.eventName||"Sans evenement";
  let event=null;
  if(eventId){event=await prisma.event.findUnique({where:{id:eventId},select:{eventDate:true,installTime:true,pickupDate:true,pickupTime:true}}).catch(()=>null)}
  const serial=String(printer.serialNumber||"");
  let current=history.find(x=>x.open===true);
  const changed=current && (String(current.eventId||"")!==String(eventId||"") || String(current.serialNumber||"")!==serial);
  if(changed){current.open=false;current.endedAt=previous?.lastSeen||nowIso;current= null;}
  if(!current){
    current={id:crypto.randomUUID(),open:true,boothName:String(boothName).toUpperCase(),eventId,eventName,
      eventDate:event?.eventDate||null,eventTime:event?.installTime||null,pickupDate:event?.pickupDate||null,pickupTime:event?.pickupTime||null,
      printerModel:printer.model||null,serialNumber:serial||null,startedAt:nowIso,endedAt:null,
      startRemaining:Number(printer.mediaRemaining),endRemaining:Number(printer.mediaRemaining),capacity:printer.mediaCapacity??null,
      used:0,lastStatus:printer.rawStatus||null,lastStatusLabel:printer.statusLabel||null,incidents:[]};
    history.unshift(current);
  }
  current.eventName=eventName; current.eventDate=event?.eventDate||current.eventDate||null; current.eventTime=event?.installTime||current.eventTime||null;
  current.pickupDate=event?.pickupDate||current.pickupDate||null; current.pickupTime=event?.pickupTime||current.pickupTime||null;
  current.endRemaining=Number(printer.mediaRemaining); current.capacity=printer.mediaCapacity??current.capacity??null;
  current.used=Math.max(0,Number(current.startRemaining)-Number(current.endRemaining)); current.endedAt=nowIso;
  current.lastStatus=printer.rawStatus||current.lastStatus||null; current.lastStatusLabel=printer.statusLabel||current.lastStatusLabel||null;
  const raw=String(printer.rawStatus||"");
  if(raw && raw!=="00000" && raw!=="00001"){
    current.incidents=current.incidents||[];
    if(!current.incidents.some(i=>i.code===raw))current.incidents.push({code:raw,label:printer.statusLabel||raw,at:nowIso});
  }
  await writeBoothPrinterHistory(boothName,history);
}
app.get("/api/admin/booths/:boothName/printer-history",moduleViewOnly("booths"),async(req,res)=>{
  const boothName=String(req.params.boothName||"").trim().toUpperCase();
  if(!["LOLA","NINA","GABIN"].includes(boothName))return res.status(400).json({ok:false,message:"Borne invalide."});
  res.json({ok:true,history:await readBoothPrinterHistory(boothName)});
});
app.delete("/api/admin/booths/:boothName/printer-history/:historyId",adminOnly,async(req,res)=>{
  const boothName=String(req.params.boothName||"").trim().toUpperCase(); const id=String(req.params.historyId||"");
  const history=(await readBoothPrinterHistory(boothName)).filter(x=>String(x.id)!==id); await writeBoothPrinterHistory(boothName,history); res.json({ok:true});
});
app.delete("/api/admin/booths/:boothName/printer-history",adminOnly,async(req,res)=>{
  const boothName=String(req.params.boothName||"").trim().toUpperCase(); await writeBoothPrinterHistory(boothName,[]); res.json({ok:true});
});

function printerFaultWatchKey(boothName){return `booth.printer-fault-watch.${String(boothName||"").toUpperCase()}`;}
async function readPrinterFaultWatch(boothName){try{const row=await prisma.appSetting.findUnique({where:{key:printerFaultWatchKey(boothName)}});return row?.value?JSON.parse(row.value):null}catch{return null}}
async function writePrinterFaultWatch(boothName,value){const key=printerFaultWatchKey(boothName);if(!value){await prisma.appSetting.delete({where:{key}}).catch(()=>{});return;}await prisma.appSetting.upsert({where:{key},update:{value:JSON.stringify(value)},create:{key,value:JSON.stringify(value)}});}
async function markPrinterHistoryResolved(boothName,code,resolvedAt){
  try{
    const history=await readBoothPrinterHistory(boothName);
    let changed=false;
    for(const h of history){
      const list=Array.isArray(h.incidents)?h.incidents:[];
      for(let i=list.length-1;i>=0;i--){
        const inc=list[i];
        if(String(inc.code||"")===String(code||"")&&!inc.resolvedAt){inc.resolvedAt=resolvedAt;changed=true;break;}
      }
      if(changed)break;
    }
    if(changed)await writeBoothPrinterHistory(boothName,history);
  }catch(err){console.error("PRINTER HISTORY RESOLVE ERROR :",err.message);}
}
async function processPrinterFaultWatch(boothName,payload){
  const p=payload?.printer||{};
  const raw=String(p.rawStatus||"").trim();
  const severity=String(p.statusSeverity||"").toUpperCase();
  const label=String(p.statusLabel||p.printerStatus||raw||"Défaut imprimante");
  const normal=!raw||raw==="00000"||raw==="00001"||severity==="OK"||severity==="PRINTING"||severity==="INFO";
  const now=new Date();
  const previous=await readPrinterFaultWatch(boothName);
  if(normal){
    if(previous?.code){
      const resolvedAt=now.toISOString();
      await markPrinterHistoryResolved(boothName,previous.code,resolvedAt);
      if(previous.incidentId){
        await prisma.mathisIncident.update({where:{id:previous.incidentId},data:{status:"RESOLVED",resolvedAt:now,diagnostic:`${previous.label||previous.code} — défaut revenu à la normale automatiquement.`}}).catch(()=>{});
      }
      await writePrinterFaultWatch(boothName,null);
    }
    return;
  }
  let state=previous;
  if(!state||String(state.code)!==raw){
    state={code:raw,label,firstSeenAt:now.toISOString(),eventId:payload?.eventId||null,n1CreatedAt:null,incidentId:null};
    await writePrinterFaultWatch(boothName,state);
    return;
  }
  const first=new Date(state.firstSeenAt||now).getTime();
  if(state.n1CreatedAt||Date.now()-first<15*60*1000)return;
  if(!payload?.eventId)return;
  const incident=await prisma.mathisIncident.create({data:{
    eventId:payload.eventId,portalRole:"AGENT_AUTO",level:1,booth:String(boothName||"").slice(0,120),
    printer:String(p.model||"Imprimante").slice(0,120),issue:label.slice(0,160),
    diagnostic:`Défaut imprimante persistant depuis 15 minutes. Code ${raw}.`.slice(0,500),
    led:raw.slice(0,180),contactFirstName:"Mathis",contactPhone:"",photosAvailable:false,
    printsAvailable:Number(p.mediaRemaining||0)>0,status:"REQUESTED"
  }});
  await addNotification({title:`🖨️ N1 automatique — ${boothName}`,message:`${label} (code ${raw}) persiste depuis 15 minutes sur ${boothName}. Assistance N1 créée automatiquement.`,type:"WARNING",source:"MATHIS",audience:"ADMIN",eventId:payload.eventId});
  state={...state,n1CreatedAt:now.toISOString(),incidentId:incident.id};
  await writePrinterFaultWatch(boothName,state);
}

app.post("/api/booth-agent/heartbeat",boothAgentOnly,async(req,res)=>{
  try{
    const boothName=String(req.body?.boothName||"").trim().slice(0,100);
    if(!boothName)return res.status(400).json({ok:false,message:"Nom de borne manquant."});

    const p=req.body?.printer && typeof req.body.printer==="object" ? req.body.printer : null;
    const previousRow=await prisma.appSetting.findUnique({where:{key:boothStatusKey(boothName)}}).catch(()=>null);
    let previousPayload={};
    try{if(previousRow?.value)previousPayload=JSON.parse(previousRow.value||"{}")}catch{}
    // Si la borne/imprimante s'eteint, conserver la derniere mesure papier connue.
    const lastPrinter=previousPayload?.printer||null;
    const effectivePrinter=p || (lastPrinter?{...lastPrinter,present:false,lastKnown:true}:null);
    const payload={
      boothName,
      agentVersion:String(req.body?.agentVersion||"").slice(0,40),
      lumaVersion:String(req.body?.lumaVersion||req.body?.lumaboothVersion||"").slice(0,40),
      eventId:String(req.body?.eventId||"").trim()||null,
      eventName:String(req.body?.eventName||"").trim().slice(0,200)||null,
      lumaActive:Boolean(req.body?.lumaActive),
      syncStatus:String(req.body?.syncStatus||"").slice(0,100),
      counts:req.body?.counts||null,
      printer:effectivePrinter?{
        model:String(effectivePrinter.model||"").slice(0,100),
        serialNumber:String(effectivePrinter.serialNumber||"").slice(0,150),
        portName:String(effectivePrinter.portName||"").slice(0,50),
        queueName:String(effectivePrinter.queueName||"").slice(0,150),
        pnpStatus:String(effectivePrinter.pnpStatus||"").slice(0,50),
        workOffline:effectivePrinter.workOffline===null||typeof effectivePrinter.workOffline==="undefined"?null:Boolean(effectivePrinter.workOffline),
        present:Boolean(effectivePrinter.present),
        rawStatus:String(effectivePrinter.rawStatus||"").slice(0,100)||null,
        statusSeverity:String(effectivePrinter.statusSeverity||"").slice(0,20)||null,
        statusLabel:String(effectivePrinter.statusLabel||"").slice(0,160)||null,
        statusColor:String(effectivePrinter.statusColor||"").slice(0,20)||null,
        statusFresh:effectivePrinter.statusFresh===null||typeof effectivePrinter.statusFresh==="undefined"?null:Boolean(effectivePrinter.statusFresh),
        statusAgeSeconds:Number.isFinite(Number(effectivePrinter.statusAgeSeconds))?Math.max(0,Number(effectivePrinter.statusAgeSeconds)):null,
        hfpRunning:effectivePrinter.hfpRunning===null||typeof effectivePrinter.hfpRunning==="undefined"?null:Boolean(effectivePrinter.hfpRunning),
        firmwareVersion:String(effectivePrinter.firmwareVersion||"").slice(0,80)||null,
        colorDataVersion:String(effectivePrinter.colorDataVersion||"").slice(0,120)||null,
        lifeCounter:Number.isFinite(Number(effectivePrinter.lifeCounter))?Number(effectivePrinter.lifeCounter):null,
        mediaFormat:String(effectivePrinter.mediaFormat||"").slice(0,50)||null,
        mediaRemaining:Number.isFinite(Number(effectivePrinter.mediaRemaining))?Number(effectivePrinter.mediaRemaining):null,
        mediaCapacity:Number.isFinite(Number(effectivePrinter.mediaCapacity))?Number(effectivePrinter.mediaCapacity):null,
        mediaPercent:Number.isFinite(Number(effectivePrinter.mediaPercent))?Math.max(0,Math.min(100,Number(effectivePrinter.mediaPercent))):null,
        mediaSource:String(effectivePrinter.mediaSource||"").slice(0,50)||null,
        mediaReadAt:effectivePrinter.mediaReadAt?String(effectivePrinter.mediaReadAt).slice(0,80):null
      }:null,
      lastSeen:new Date().toISOString()
    };
    // V8.5.89 : transition de connexion explicite et journalisee.
    // Une coupure de heartbeat >= 45 s est consideree comme une vraie reconnexion.
    // Ce seuil est volontairement inferieur au seuil d'affichage "hors ligne" (60 s)
    // afin que toute borne vue hors ligne dans l'Admin declenche bien une notification au retour.
    let previousSeenMs=NaN;
    if(previousRow?.value){
      try{
        const previous=JSON.parse(previousRow.value||"{}");
        previousSeenMs=previous?.lastSeen?new Date(previous.lastSeen).getTime():NaN;
      }catch{}
    }
    const nowMs=Date.now();
    const gapMs=Number.isFinite(previousSeenMs)?Math.max(0,nowMs-previousSeenMs):null;
    const isConnectionTransition=!Number.isFinite(previousSeenMs) || gapMs>=45000;

    // LP28 : anti-spam de reconnexion. Un réseau instable peut provoquer des dizaines
    // de transitions >=45 s ; on conserve l'état temps réel mais on limite la notification
    // Admin à une par borne toutes les 10 heures.
    const connectionNotifKey=`boothConnectedNotification:${boothName}`;
    const previousNotifRow=isConnectionTransition
      ? await prisma.appSetting.findUnique({where:{key:connectionNotifKey}}).catch(()=>null)
      : null;
    const previousNotifMs=previousNotifRow?.value?new Date(previousNotifRow.value).getTime():NaN;
    const connectionNotifCooldownMs=10*60*60*1000;
    const shouldNotifyConnection=isConnectionTransition &&
      (!Number.isFinite(previousNotifMs) || nowMs-previousNotifMs>=connectionNotifCooldownMs);

    await prisma.appSetting.upsert({
      where:{key:boothStatusKey(boothName)},
      update:{value:JSON.stringify(payload)},
      create:{key:boothStatusKey(boothName),value:JSON.stringify(payload)}
    });

    if(p && p.mediaRemaining!==null && typeof p.mediaRemaining!=="undefined"){
      await updateBoothPrinterHistory(boothName,payload,previousPayload).catch(err=>console.error("PRINTER HISTORY ERROR :",err));
      await processPrinterFaultWatch(boothName,payload).catch(err=>console.error("PRINTER FAULT WATCH ERROR :",err));
    }

    if(shouldNotifyConnection){
      const eventPart=payload.eventName?`\nÉvénement : ${payload.eventName}`:"";
      const agentPart=payload.agentVersion?`\nAgent : V${String(payload.agentVersion).replace(/^v/i,"")}`:"";
      try{
        const n=await addNotification({
          title:`🟢 Borne ${String(boothName).toUpperCase()} connectée`,
          message:`${String(boothName).toUpperCase()} vient de se connecter à LP28.${eventPart}${agentPart}`,
          type:"SUCCESS",
          source:"BOOTH_CONNECTED",
          audience:"ADMIN",
          eventId:payload.eventId||null
        });
        await prisma.appSetting.upsert({where:{key:connectionNotifKey},update:{value:new Date(nowMs).toISOString()},create:{key:connectionNotifKey,value:new Date(nowMs).toISOString()}});
        console.log(`BOOTH CONNECTED NOTIFICATION OK : ${boothName} / ${n.id} / gap=${gapMs===null?"first":Math.round(gapMs/1000)+"s"}`);
      }catch(err){
        console.error("BOOTH CONNECTED NOTIFICATION ERROR :",err);
      }
    }

    res.json({ok:true,lastSeen:payload.lastSeen});
  }catch(err){
    if(isDatabaseUnavailable(err))return sendTemporaryDatabaseUnavailable(res,"BOOTH HEARTBEAT",err);
    console.error("BOOTH HEARTBEAT ERROR :",err);
    res.status(500).json({ok:false,message:"Supervision borne impossible."});
  }
});

app.get("/api/admin/booths",moduleViewOnly("booths"),async(req,res)=>{
  try{
    const rows=await prisma.appSetting.findMany({where:{key:{startsWith:"boothStatus:"}}}); const now=Date.now(); const byName={};
    for(const row of rows){try{const s=JSON.parse(row.value||"{}");const ageMs=s.lastSeen?now-new Date(s.lastSeen).getTime():Number.MAX_SAFE_INTEGER;s.online=ageMs<=60000;s.ageSeconds=Math.max(0,Math.round(ageMs/1000));if(s.printer){const mt=s.printer.mediaReadAt?new Date(s.printer.mediaReadAt).getTime():NaN;if(Number.isFinite(mt)){const ma=Math.max(0,now-mt);s.printer.mediaAgeSeconds=Math.round(ma/1000);s.printer.mediaFresh=ma<=180000}else{s.printer.mediaAgeSeconds=null;s.printer.mediaFresh=false}}byName[String(s.boothName||"").trim().toUpperCase()]=s}catch{}}
    const names=["LOLA","NINA","GABIN"]; const controls=Object.fromEntries(await Promise.all(names.map(async name=>[name,await readBoothControl(name)])));
    const configured=names.map(name=>{const s=byName[name]||{boothName:name,online:false,lastSeen:null,eventId:null,eventName:null,lumaActive:false,syncStatus:"Aucune communication",counts:null,printer:null,ageSeconds:null};return {...s,display:controls[name].display,powerClient:controls[name].powerClient,lockScreen:{enabled:controls[name].lockScreen.enabled,lockAt:controls[name].lockScreen.lockAt,unlockAt:controls[name].lockScreen.unlockAt,locked:controls[name].lockScreen.locked,pinConfigured:Boolean(controls[name].lockScreen.pin),updatedAt:controls[name].lockScreen.updatedAt},lastCommand:controls[name].command};});
    const extras=Object.values(byName).filter(s=>!names.includes(String(s.boothName||"").toUpperCase())); res.json({ok:true,booths:[...configured,...extras]});
  }catch(err){console.error("ADMIN BOOTHS ERROR :",err);res.status(500).json({ok:false,message:"Lecture des bornes impossible."});}
});


// ======================================================
// LP28 WIDGET ANDROID - SUPERVISION V1
// ======================================================
app.get("/api/widget/summary", userOnly, async(req,res)=>{
  try{
    const now=Date.now();
    const rows=await prisma.appSetting.findMany({where:{key:{startsWith:"boothStatus:"}}});
    const byName={};
    for(const row of rows){
      try{
        const s=JSON.parse(row.value||"{}");
        const ageMs=s.lastSeen?now-new Date(s.lastSeen).getTime():Number.MAX_SAFE_INTEGER;
        s.online=ageMs<=60000;
        s.ageSeconds=Number.isFinite(ageMs)?Math.max(0,Math.round(ageMs/1000)):null;
        byName[String(s.boothName||"").trim().toUpperCase()]=s;
      }catch{}
    }
    const widgetUser=req.currentUser||await sessionUser(req);
    const [events,incidents,n1Count,widgetNotifications]=await Promise.all([
      prisma.event.findMany({
        where:{archived:false,status:"IN_PROGRESS"},
        orderBy:{eventDate:"asc"},
        take:5,
        select:{id:true,name:true,eventDate:true,address:true,printer:{select:{remainingPrints:true,loadedCapacity:true}}}
      }),
      prisma.mathisIncident.findMany({
        where:{level:{gte:2},status:{notIn:["RESOLVED","CLOSED"]}},
        orderBy:{createdAt:"desc"},
        take:20,
        select:{id:true,level:true,status:true,booth:true,issue:true,createdAt:true,event:{select:{id:true,name:true}}}
      }),
      prisma.mathisIncident.count({
        where:{level:1,event:{archived:false,status:"IN_PROGRESS"}}
      }),
      prisma.appNotification.findMany({
        where:notificationWhere(widgetUser),
        include:{reads:{where:{userId:widgetUser.id}}},
        orderBy:{createdAt:"desc"},
        take:100
      })
    ]);
    const eventById=new Map(events.map(e=>[e.id,e]));
    const eventByName=new Map(events.map(e=>[String(e.name||"").trim().toLowerCase(),e]));
    const booths=["LOLA","NINA","GABIN"].map(name=>{
      const s=byName[name]||{};
      const event=(s.eventId&&eventById.get(s.eventId)) || eventByName.get(String(s.eventName||"").trim().toLowerCase()) || null;
      const printer=event?.printer||null;
      return {
        boothName:name,
        online:Boolean(s.online),
        lumaActive:Boolean(s.lumaActive),
        eventName:s.eventName||event?.name||null,
        lastSeen:s.lastSeen||null,
        ageSeconds:Number.isFinite(Number(s.ageSeconds))?Number(s.ageSeconds):null,
        // Widget: afficher le compteur média réellement remonté par l'imprimante de CETTE borne.
        // On ne lie pas le compteur au stock/imprimante affecté à l'événement.
        printCounter:(s.printer && Number.isFinite(Number(s.printer.mediaRemaining)) && Number.isFinite(Number(s.printer.mediaCapacity)) && Number(s.printer.mediaCapacity)>0)
          ? {remaining:Number(s.printer.mediaRemaining),capacity:Number(s.printer.mediaCapacity)}
          : null
      };
    });
    res.json({
      ok:true,
      generatedAt:new Date().toISOString(),
      booths,
      events:events.map(e=>({id:e.id,name:e.name,eventDate:e.eventDate,address:e.address||null})),
      n1Count,
      alerts:incidents.map(i=>({id:i.id,level:i.level,status:i.status,booth:i.booth||null,issue:i.issue||null,createdAt:i.createdAt,event:i.event||null})),
      alertCount:incidents.length,
      notificationCount:widgetNotifications.filter(n=>!n.reads?.length).length,
      notifications:widgetNotifications.slice(0,5).map(n=>({
        id:n.id,title:n.title,message:n.message,type:n.type,source:n.source,eventId:n.eventId,createdAt:n.createdAt,read:Boolean(n.reads?.length)
      }))
    });
  }catch(err){
    console.error("WIDGET SUMMARY ERROR",err);
    res.status(500).json({ok:false,message:"Impossible de charger le widget LP28."});
  }
});

// ======================================================
// LUMABOOTH / FOTOSHARE - MODE TEST WEBHOOK
// ======================================================
// URL à renseigner dans LumaBooth > Déclencheurs > URL :
// https://location-photobooth-28-suite.onrender.com/api/lumabooth/test
//
// Cette route observe uniquement ce que LumaBooth envoie.
// Elle n'importe encore aucune photo dans LP28.
app.get("/api/lumabooth/test", async (req,res)=>{
  try{
    const payload={
      receivedAt:new Date().toISOString(),
      method:req.method,
      ip:req.ip,
      query:req.query,
      userAgent:req.get("user-agent") || null
    };

    console.log("================ LUMABOOTH TEST ================");
    console.log(JSON.stringify(payload,null,2));
    console.log("=================================================");

    res
      .status(200)
      .type("text/plain")
      .send("LP28 LumaBooth test OK");

  }catch(err){
    console.error("Erreur webhook LumaBooth test :",err);

    res
      .status(500)
      .type("text/plain")
      .send("LP28 LumaBooth test ERROR");
  }
});

app.post("/api/lumabooth/test", async (req,res)=>{
  try{
    const payload={
      receivedAt:new Date().toISOString(),
      method:req.method,
      ip:req.ip,
      query:req.query,
      body:req.body,
      contentType:req.get("content-type") || null,
      userAgent:req.get("user-agent") || null
    };

    console.log("================ LUMABOOTH TEST ================");
    console.log(JSON.stringify(payload,null,2));
    console.log("=================================================");

    res.json({
      ok:true,
      message:"LP28 LumaBooth test OK"
    });

  }catch(err){
    console.error("Erreur webhook LumaBooth test :",err);

    res.status(500).json({
      ok:false,
      message:"LP28 LumaBooth test ERROR"
    });
  }
});

app.get("/api/health", async (req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ ok: true, app: "Location Photobooth 28 Suite", version: "8.2.1", database: "ok" });
  } catch {
    res.status(500).json({ ok: false, database: "error" });
  }
});

app.get("/api/session", async (req,res)=>{
  let user=await sessionUser(req);
  if(!user&&req.session?.userId){
    delete req.session.userId;delete req.session.role;req.session.admin=false;
  }
  if(!user){user=await trustedUserFromRequest(req);if(user){await setAuthenticatedSession(req,user);await new Promise(resolve=>req.session.save(()=>resolve()));}}
  res.json({authenticated:Boolean(user||(!req.session?.userId&&req.session?.admin)),user:user?safeUser(user):null,legacy:Boolean(!user&&!req.session?.userId&&req.session?.admin)});
});

app.post("/api/login", async (req,res)=>{
  try{
    const login=String(req.body?.login||req.body?.email||"").trim(); const password=String(req.body?.password||"");
    const email=normalizeEmail(login), username=normalizeUsername(login), phone=normalizePhone(login);
    let user=await prisma.user.findFirst({where:{OR:[...(email?[{email}]:[]),...(username?[{username}]:[]),...(phone?[{phone}]:[])]}});
    // Transition douce : le premier login avec les identifiants Render crée Johan en base.
    if(!user && email===ADMIN_EMAIL && password===ADMIN_PASSWORD){
      user=await prisma.user.create({data:{email:ADMIN_EMAIL,username:"johan",name:"Johan",role:"ADMIN",active:true,passwordHash:hashPassword(password)}});
    }
    if(!user||!verifyPassword(password,user.passwordHash))return res.status(401).json({ok:false,message:"Identifiants incorrects."});
    if(!user.active||accountStatus(user)==="BLOCKED")return res.status(403).json({ok:false,message:"Ce compte est actuellement bloqué. Contacte l'administrateur LP28."});
    if(accountStatus(user)==="REVOKED")return res.status(403).json({ok:false,message:"L'accès de ce compte a été révoqué par l'administrateur LP28."});
    if(user.totpEnabled){
      const trusted=await trustedUserFromRequest(req);
      if(!trusted||trusted.id!==user.id){ req.session.pending2faUserId=user.id; return req.session.save(()=>res.json({ok:true,requires2fa:true,user:{name:user.name}})); }
    }
    await setAuthenticatedSession(req,user); await prisma.user.update({where:{id:user.id},data:{lastLoginAt:new Date()}});
    req.session.save(err=>err?res.status(500).json({ok:false,message:"Impossible d'enregistrer la session."}):res.json({ok:true,authenticated:true,user:safeUser(user)}));
  }catch(err){console.error("LOGIN ERROR",err);res.status(500).json({ok:false,message:"Connexion impossible."});}
});

app.post("/api/login/2fa",async(req,res)=>{
  const userId=req.session?.pending2faUserId; if(!userId)return res.status(400).json({ok:false,message:"Connexion 2FA expirée."});
  const user=await prisma.user.findUnique({where:{id:userId}}); if(!user||!user.totpEnabled||!user.active||accountStatus(user)!=="ACTIVE")return res.status(400).json({ok:false,message:"2FA indisponible pour ce compte."});
  let valid=verifyTotp(user.totpSecret,req.body?.code); let recovery=false;
  if(!valid){ const code=String(req.body?.code||"").trim().toUpperCase(); const hashes=Array.isArray(user.recoveryCodes)?user.recoveryCodes:[]; const h=sha256(code); if(hashes.includes(h)){valid=true;recovery=true;await prisma.user.update({where:{id:user.id},data:{recoveryCodes:hashes.filter(x=>x!==h)}});} }
  if(!valid)return res.status(401).json({ok:false,message:"Code de sécurité incorrect."});
  delete req.session.pending2faUserId; await setAuthenticatedSession(req,user); await prisma.user.update({where:{id:user.id},data:{lastLoginAt:new Date()}});
  if(req.body?.trustDevice){
    const label=String(req.body?.deviceLabel||"").trim().slice(0,80);
    if(!label)return res.status(400).json({ok:false,message:"Donne un nom à cet appareil (ex. PC Johan ou Samsung S26 Ultra)."});
    const raw=randomToken();
    await prisma.trustedDevice.create({data:{userId:user.id,tokenHash:sha256(raw),label,expiresAt:new Date(Date.now()+TRUST_DAYS*86400000)}});
    res.cookie(TRUST_COOKIE,raw,{httpOnly:true,sameSite:"lax",secure:process.env.NODE_ENV==="production",maxAge:TRUST_DAYS*86400000});
  }
  req.session.save(()=>res.json({ok:true,authenticated:true,user:safeUser(user),recoveryCodeUsed:recovery}));
});

app.post("/api/logout",async(req,res)=>{
  const raw=parseCookies(req)[TRUST_COOKIE];
  if(raw)await prisma.trustedDevice.deleteMany({where:{tokenHash:sha256(raw)}}).catch(()=>{});
  res.clearCookie(TRUST_COOKIE,{httpOnly:true,sameSite:"lax",secure:process.env.NODE_ENV==="production"});
  req.session.destroy(()=>res.json({ok:true}));
});

app.get("/api/admin/users",adminOnly,async(req,res)=>{const users=await prisma.user.findMany({orderBy:{createdAt:"asc"}});res.json({ok:true,users:users.map(safeUser)});});
app.post("/api/admin/invitations",adminOnly,async(req,res)=>{
  const creator=await prisma.user.findUnique({where:{id:req.session.userId}}); if(!creator)return res.status(409).json({ok:false,message:"Reconnecte-toi avec le compte administrateur Johan avant d'envoyer une invitation."});
  const firstName=normalizePersonName(req.body?.firstName),lastName=normalizePersonName(req.body?.lastName);
  if(!firstName||!lastName)return res.status(400).json({ok:false,message:"Le prénom et le nom sont obligatoires."});
  const role=["ADMIN","INTERVENANT","VIEWER"].includes(req.body?.role)?req.body.role:"VIEWER";
  let collaboratorId=role==="INTERVENANT"?String(req.body?.collaboratorId||"").trim()||null:null;
  if(collaboratorId){const exists=await prisma.collaborator.findUnique({where:{id:collaboratorId}});if(!exists)return res.status(400).json({ok:false,message:"Intervenant introuvable."});}
  const raw=randomToken(); const expiresAt=new Date(Date.now()+10*60*1000);
  const defaultAllowed=role==="INTERVENANT"?["dashboard","events","planning","materialPlanning"]:role==="VIEWER"?["dashboard","planning"]:null;
  const incomingPermissions=req.body?.permissions&&typeof req.body.permissions==="object"?req.body.permissions:{};
  const invitationPermissions=role==="ADMIN"?incomingPermissions:{...incomingPermissions,allowedModules:Array.isArray(incomingPermissions.allowedModules)?incomingPermissions.allowedModules:defaultAllowed,accountStatus:"ACTIVE"};
  const inv=await prisma.userInvitation.create({data:{tokenHash:sha256(raw),name:`${firstName} ${lastName}`,firstName,lastName,email:normalizeEmail(req.body?.email),phone:normalizePhone(req.body?.phone),collaboratorId,role,permissions:invitationPermissions,expiresAt,createdById:creator.id}});
  const url=`${appBaseUrl(req)}/inscription/${raw}`; res.json({ok:true,url,expiresAt:inv.expiresAt});
});
app.get("/api/register/:token",async(req,res)=>{const inv=await prisma.userInvitation.findUnique({where:{tokenHash:sha256(req.params.token)}});if(!inv||inv.usedAt||inv.expiresAt<=new Date())return res.status(410).json({ok:false,message:"Ce lien d'inscription est expiré ou déjà utilisé."});res.json({ok:true,invitation:{name:inv.name,firstName:inv.firstName,lastName:inv.lastName,email:inv.email,phone:inv.phone,role:inv.role,expiresAt:inv.expiresAt}});});
app.post("/api/register/:token",async(req,res)=>{
  const inv=await prisma.userInvitation.findUnique({where:{tokenHash:sha256(req.params.token)}}); if(!inv||inv.usedAt||inv.expiresAt<=new Date())return res.status(410).json({ok:false,message:"Ce lien d'inscription est expiré ou déjà utilisé."});
  const firstName=normalizePersonName(req.body?.firstName||inv.firstName),lastName=normalizePersonName(req.body?.lastName||inv.lastName);
  const username=normalizeUsername(req.body?.username),email=normalizeEmail(req.body?.email||inv.email),phone=normalizePhone(req.body?.phone||inv.phone),password=String(req.body?.password||"");
  if(!firstName||!lastName)return res.status(400).json({ok:false,message:"Le prénom et le nom sont obligatoires."});
  if(!username||username.length<3)return res.status(400).json({ok:false,message:"L'identifiant doit contenir au minimum 3 caractères."});
  const passwordError=passwordPolicyError(password);if(passwordError)return res.status(400).json({ok:false,message:passwordError});
  try{
    const user=await prisma.$transaction(async tx=>{
      let collaboratorId=inv.collaboratorId||null;
      if(inv.role==="INTERVENANT"){
        if(collaboratorId){
          await tx.collaborator.update({where:{id:collaboratorId},data:{firstName,lastName,email:email||undefined,phone:phone||undefined,active:true}});
        }else{
          const or=[];if(email)or.push({email});if(phone)or.push({phone});
          const existing=or.length?await tx.collaborator.findFirst({where:{OR:or}}):null;
          if(existing){collaboratorId=existing.id;await tx.collaborator.update({where:{id:existing.id},data:{firstName,lastName,email:email||undefined,phone:phone||undefined,active:true}});}
          else{const c=await tx.collaborator.create({data:{firstName,lastName,email,phone,active:true}});collaboratorId=c.id;}
        }
      }
      let u;
      if(inv.targetUserId){
        const target=await tx.user.findUnique({where:{id:inv.targetUserId}});const currentPermissions=permissionsObject(target);u=await tx.user.update({where:{id:inv.targetUserId},data:{passwordHash:hashPassword(password),username,email,phone,firstName,lastName,name:`${firstName} ${lastName}`,active:true,permissions:{...currentPermissions,accountStatus:"ACTIVE"}}});await tx.trustedDevice.deleteMany({where:{userId:u.id}});
      }else{
        u=await tx.user.create({data:{name:`${firstName} ${lastName}`,firstName,lastName,collaboratorId,email,phone,username,passwordHash:hashPassword(password),role:inv.role,permissions:inv.permissions||{},active:true}});
      }
      await tx.userInvitation.update({where:{id:inv.id},data:{usedAt:new Date()}});return u;
    });
    res.json({ok:true,user:safeUser(user)});
  }catch(err){console.error("REGISTER ERROR",err);res.status(409).json({ok:false,message:"Identifiant, e-mail, téléphone ou intervenant déjà associé à un autre compte."});}
});
app.patch("/api/admin/users/:id",adminOnly,async(req,res)=>{
  const data={};
  if(["ADMIN","INTERVENANT","VIEWER"].includes(req.body?.role))data.role=req.body.role;
  if(req.body?.permissions&&typeof req.body.permissions==="object")data.permissions=req.body.permissions;
  const u=await prisma.user.update({where:{id:req.params.id},data});
  res.json({ok:true,user:safeUser(u)});
});
app.patch("/api/admin/users/:id/permissions",adminOnly,async(req,res)=>{
  const target=await prisma.user.findUnique({where:{id:req.params.id}});
  if(!target)return res.status(404).json({ok:false,message:"Compte introuvable."});
  if(target.role==="ADMIN")return res.status(400).json({ok:false,message:"Les comptes administrateurs conservent l'accès complet."});
  const SAFE_MODULES=["dashboard","events","planning","materialPlanning","galleries","booths","collaborators"];
  const SAFE_EVENT_ACTIONS=["view","navigate","share","start","complete","contract","documents","edit","archive","delete","google"];
  const allowed=Array.isArray(req.body?.allowedModules)?req.body.allowedModules.filter(x=>SAFE_MODULES.includes(x)):[];
  const eventActions=Array.isArray(req.body?.eventActions)?req.body.eventActions.filter(x=>SAFE_EVENT_ACTIONS.includes(x)):[];
  if(!allowed.includes("dashboard"))allowed.unshift("dashboard");
  const p=permissionsObject(target);
  const u=await prisma.user.update({where:{id:target.id},data:{permissions:{...p,allowedModules:allowed,eventActions}}});
  res.json({ok:true,user:safeUser(u)});
});
app.patch("/api/admin/users/:id/access",adminOnly,async(req,res)=>{
  const target=await prisma.user.findUnique({where:{id:req.params.id}});
  if(!target)return res.status(404).json({ok:false,message:"Compte introuvable."});
  if(target.id===req.session.userId)return res.status(400).json({ok:false,message:"Tu ne peux pas bloquer ou révoquer ton propre compte administrateur."});
  const action=String(req.body?.action||"").toUpperCase();
  const p=permissionsObject(target);
  let active=target.active,status=accountStatus(target);
  if(action==="BLOCK"){active=false;status="BLOCKED";}
  else if(action==="UNBLOCK"){active=true;status="ACTIVE";}
  else if(action==="REVOKE"){active=false;status="REVOKED";}
  else if(action==="RESTORE"){active=true;status="ACTIVE";}
  else return res.status(400).json({ok:false,message:"Action inconnue."});
  const u=await prisma.user.update({where:{id:target.id},data:{active,permissions:{...p,accountStatus:status}}});
  if(status!=="ACTIVE")await prisma.trustedDevice.deleteMany({where:{userId:target.id}});
  res.json({ok:true,user:safeUser(u)});
});
app.post("/api/admin/users/:id/reset-password",adminOnly,async(req,res)=>{const raw=randomToken();const expiresAt=new Date(Date.now()+10*60*1000);const target=await prisma.user.findUnique({where:{id:req.params.id}});if(!target)return res.status(404).json({ok:false,message:"Compte introuvable."});const inv=await prisma.userInvitation.create({data:{tokenHash:sha256(raw),name:target.name,firstName:target.firstName,lastName:target.lastName,email:target.email,phone:target.phone,collaboratorId:target.collaboratorId,role:target.role,permissions:target.permissions||{},targetUserId:target.id,expiresAt,createdById:req.session.userId}});res.json({ok:true,url:`${appBaseUrl(req)}/inscription/${raw}`,expiresAt:inv.expiresAt,reset:true});});
app.post("/api/account/change-password",userOnly,async(req,res)=>{
  try{
    const user=await prisma.user.findUnique({where:{id:req.session.userId}});
    if(!user)return res.status(401).json({ok:false,message:"Session expirée."});
    const current=String(req.body?.currentPassword||""), next=String(req.body?.newPassword||"");
    if(!verifyPassword(current,user.passwordHash))return res.status(400).json({ok:false,message:"Le mot de passe actuel est incorrect."});
    if(next.length<8||!/[A-ZÀ-ÖØ-Ý]/.test(next)||!/[0-9]/.test(next)||!/[^A-Za-z0-9À-ÖØ-öø-ÿ]/.test(next))return res.status(400).json({ok:false,message:"Le nouveau mot de passe doit contenir au moins 8 caractères, 1 majuscule, 1 chiffre et 1 caractère spécial."});
    if(verifyPassword(next,user.passwordHash))return res.status(400).json({ok:false,message:"Choisis un mot de passe différent de l’actuel."});
    await prisma.user.update({where:{id:user.id},data:{passwordHash:hashPassword(next)}});
    await prisma.trustedDevice.deleteMany({where:{userId:user.id}});
    res.clearCookie(TRUST_COOKIE,{httpOnly:true,sameSite:"lax",secure:process.env.NODE_ENV==="production"});
    res.json({ok:true,message:"Mot de passe modifié."});
  }catch(err){console.error("CHANGE PASSWORD ERROR",err);res.status(500).json({ok:false,message:"Impossible de modifier le mot de passe."});}
});
app.post("/api/account/2fa/setup",userOnly,async(req,res)=>{const user=await prisma.user.findUnique({where:{id:req.session.userId}});if(!user)return res.status(401).json({ok:false});const secret=base32Encode(crypto.randomBytes(20));req.session.pendingTotpSecret=secret;const label=encodeURIComponent(`LP28 Suite:${user.username||user.email||user.name}`);const issuer=encodeURIComponent("LP28 Suite");const uri=`otpauth://totp/${label}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;const qrDataUrl=await QRCode.toDataURL(uri);req.session.save(()=>res.json({ok:true,secret,qrDataUrl}));});
app.post("/api/account/2fa/enable",userOnly,async(req,res)=>{const secret=req.session.pendingTotpSecret;if(!secret||!verifyTotp(secret,req.body?.code))return res.status(400).json({ok:false,message:"Code Authenticator incorrect."});const codes=Array.from({length:8},()=>`${crypto.randomBytes(4).toString("hex").slice(0,4)}-${crypto.randomBytes(4).toString("hex").slice(0,4)}`.toUpperCase());await prisma.user.update({where:{id:req.session.userId},data:{totpEnabled:true,totpSecret:secret,recoveryCodes:codes.map(sha256)}});delete req.session.pendingTotpSecret;req.session.save(()=>res.json({ok:true,recoveryCodes:codes}));});
app.get("/api/account/trusted-devices",userOnly,async(req,res)=>{
  const devices=await prisma.trustedDevice.findMany({where:{userId:req.session.userId,expiresAt:{gt:new Date()}},include:{user:true},orderBy:{lastUsedAt:"desc"}});
  res.json({ok:true,devices:devices.map(d=>({id:d.id,label:d.label,ownerName:safeUser(d.user).displayName,expiresAt:d.expiresAt,lastUsedAt:d.lastUsedAt,createdAt:d.createdAt}))});
});
app.delete("/api/account/trusted-devices/:id",userOnly,async(req,res)=>{await prisma.trustedDevice.deleteMany({where:{id:req.params.id,userId:req.session.userId}});res.json({ok:true});});


app.get("/api/notifications",userOnly,async(req,res)=>{
 const user=req.currentUser||await sessionUser(req);const rows=await prisma.appNotification.findMany({where:notificationWhere(user),include:{reads:{where:{userId:user.id}}},orderBy:{createdAt:"desc"},take:100});
 res.json({ok:true,notifications:rows.map(n=>({id:n.id,title:n.title,message:n.message,type:n.type,source:n.source,eventId:n.eventId,createdAt:n.createdAt,read:n.reads.length>0}))});
});
app.post("/api/notifications/:id/read",userOnly,async(req,res)=>{
 const user=req.currentUser||await sessionUser(req);const n=await prisma.appNotification.findFirst({where:{id:req.params.id,...notificationWhere(user)}});if(!n)return res.status(404).json({ok:false});
 await prisma.appNotificationRead.upsert({where:{notificationId_userId:{notificationId:n.id,userId:user.id}},update:{readAt:new Date()},create:{notificationId:n.id,userId:user.id}});res.json({ok:true});
});
app.post("/api/notifications/read-all",userOnly,async(req,res)=>{
 const user=req.currentUser||await sessionUser(req);const rows=await prisma.appNotification.findMany({where:notificationWhere(user),select:{id:true}});const now=new Date();
 await Promise.all(rows.map(n=>prisma.appNotificationRead.upsert({where:{notificationId_userId:{notificationId:n.id,userId:user.id}},update:{readAt:now,dismissedAt:null},create:{notificationId:n.id,userId:user.id,readAt:now}})));
 res.json({ok:true,count:rows.length});
});
app.delete("/api/notifications/:id",userOnly,async(req,res)=>{
 const user=req.currentUser||await sessionUser(req);const n=await prisma.appNotification.findFirst({where:{id:req.params.id,...notificationWhere(user)}});if(!n)return res.status(404).json({ok:false,message:"Notification introuvable."});
 await prisma.appNotificationRead.upsert({where:{notificationId_userId:{notificationId:n.id,userId:user.id}},update:{dismissedAt:new Date()},create:{notificationId:n.id,userId:user.id,dismissedAt:new Date()}});res.json({ok:true});
});
app.delete("/api/notifications",userOnly,async(req,res)=>{
 const user=req.currentUser||await sessionUser(req);const rows=await prisma.appNotification.findMany({where:notificationWhere(user),select:{id:true}});const now=new Date();
 await Promise.all(rows.map(n=>prisma.appNotificationRead.upsert({where:{notificationId_userId:{notificationId:n.id,userId:user.id}},update:{dismissedAt:now},create:{notificationId:n.id,userId:user.id,dismissedAt:now}})));
 res.json({ok:true,count:rows.length});
});
app.post("/api/push/delivery/:token/received",async(req,res)=>{
 const token=String(req.params.token||"");if(!token)return res.status(400).json({ok:false});
 const d=await prisma.pushDelivery.findUnique({where:{receiptToken:token}}).catch(()=>null);if(!d)return res.status(404).json({ok:false});
 await prisma.pushDelivery.update({where:{id:d.id},data:{status:d.openedAt?"OPENED":"RECEIVED",receivedAt:d.receivedAt||new Date()}});res.json({ok:true});
});
app.post("/api/push/delivery/:token/opened",async(req,res)=>{
 const token=String(req.params.token||"");if(!token)return res.status(400).json({ok:false});
 const d=await prisma.pushDelivery.findUnique({where:{receiptToken:token}}).catch(()=>null);if(!d)return res.status(404).json({ok:false});
 const now=new Date();await prisma.pushDelivery.update({where:{id:d.id},data:{status:"OPENED",receivedAt:d.receivedAt||now,openedAt:now}});res.json({ok:true});
});
app.get("/api/admin/push-history",adminOnly,async(req,res)=>{
 const rows=await prisma.pushDelivery.findMany({orderBy:{createdAt:"desc"},take:250});
 const userIds=[...new Set(rows.map(x=>x.userId))],notificationIds=[...new Set(rows.map(x=>x.notificationId))];
 const [users,notifications]=await Promise.all([prisma.user.findMany({where:{id:{in:userIds}},select:{id:true,firstName:true,lastName:true,name:true,email:true,role:true}}),prisma.appNotification.findMany({where:{id:{in:notificationIds}},select:{id:true,title:true,message:true,eventId:true,source:true}})]);
 const um=new Map(users.map(u=>[u.id,u])),nm=new Map(notifications.map(n=>[n.id,n]));
 res.json({ok:true,history:rows.map(d=>{const u=um.get(d.userId)||{},n=nm.get(d.notificationId)||{};return {id:d.id,notificationId:d.notificationId,title:n.title||"Notification",message:n.message||"",eventId:n.eventId||null,source:n.source||"",userId:d.userId,userName:[u.firstName,u.lastName].filter(Boolean).join(" ")||u.name||u.email||"Utilisateur",role:u.role||"",deviceLabel:d.deviceLabel||"Appareil",status:d.status,sentAt:d.sentAt,receivedAt:d.receivedAt,openedAt:d.openedAt,failedAt:d.failedAt,error:d.error,createdAt:d.createdAt};})});
});
app.post("/api/admin/notifications",adminOnly,async(req,res)=>{
 const b=req.body||{};if(!String(b.title||"").trim()||!String(b.message||"").trim())return res.status(400).json({ok:false,message:"Titre et message obligatoires."});
 const audience=["ADMIN","ALL","INTERVENANTS","VIEWERS","USER"].includes(b.audience)?b.audience:"ADMIN";if(audience==="USER"&&!b.targetUserId)return res.status(400).json({ok:false,message:"Choisis un utilisateur."});
 res.json({ok:true,notification:await addNotification({...b,audience,targetUserId:audience==="USER"?b.targetUserId:null,source:"MANUAL"})});
});
app.post("/api/push/native/register",userOnly,async(req,res)=>{
  try{
    const token=String(req.body?.token||"").trim();
    const deviceLabel=String(req.body?.deviceLabel||"Android LP28").trim().slice(0,120)||null;
    if(!token || token.length<20)return res.status(400).json({ok:false,message:"Token FCM invalide."});
    let user=req.currentUser||null;
    if(!user && req.session?.userId)user=await prisma.user.findUnique({where:{id:req.session.userId}}).catch(()=>null);
    if(!user && req.session?.admin===true)user=await prisma.user.findFirst({where:{active:true,role:"ADMIN"},orderBy:{createdAt:"asc"}}).catch(()=>null);
    if(!user)return res.status(401).json({ok:false,message:"Utilisateur introuvable."});
    const row=await prisma.nativePushToken.upsert({
      where:{token},
      create:{userId:user.id,token,deviceLabel,platform:"ANDROID",active:true},
      update:{userId:user.id,deviceLabel,platform:"ANDROID",active:true}
    });
    return res.json({ok:true,id:row.id,active:row.active});
  }catch(err){
    console.error("Enregistrement token FCM :",err);
    return res.status(500).json({ok:false,message:err.message||"Erreur FCM."});
  }
});
app.post("/api/push/native/unregister",userOnly,async(req,res)=>{
  try{
    const token=String(req.body?.token||"").trim();
    if(token)await prisma.nativePushToken.updateMany({where:{token},data:{active:false}});
    return res.json({ok:true});
  }catch(err){return res.status(500).json({ok:false,message:err.message||"Erreur FCM."});}
});
app.get("/api/push/native/status",userOnly,async(req,res)=>{
  try{
    const userId=req.currentUser?.id||req.session?.userId||null;
    const count=userId?await prisma.nativePushToken.count({where:{userId,active:true}}):0;
    return res.json({ok:true,configured:nativePushConfigured(),activeDevices:count});
  }catch(err){return res.status(500).json({ok:false,message:err.message||"Erreur FCM."});}
});

app.get("/api/push/status",userOnly,async(req,res)=>{
  const user=req.currentUser||await sessionUser(req);
  const count=await prisma.pushSubscription.count({where:{userId:user.id,active:true}}).catch(()=>0);
  res.json({ok:true,configured:pushConfigured(),publicKey:pushConfigured()?VAPID_PUBLIC_KEY:null,subscriptions:count});
});
app.post("/api/push/subscribe",userOnly,async(req,res)=>{
  if(!pushConfigured())return res.status(503).json({ok:false,message:"Push non configuré sur le serveur."});
  const user=req.currentUser||await sessionUser(req),b=req.body||{},s=b.subscription||b;
  if(!s.endpoint||!s.keys?.p256dh||!s.keys?.auth)return res.status(400).json({ok:false,message:"Abonnement Push invalide."});
  await prisma.pushSubscription.upsert({where:{endpoint:s.endpoint},update:{userId:user.id,p256dh:s.keys.p256dh,auth:s.keys.auth,deviceLabel:String(b.deviceLabel||"").slice(0,100)||null,userAgent:String(req.headers["user-agent"]||"").slice(0,500),active:true},create:{userId:user.id,endpoint:s.endpoint,p256dh:s.keys.p256dh,auth:s.keys.auth,deviceLabel:String(b.deviceLabel||"").slice(0,100)||null,userAgent:String(req.headers["user-agent"]||"").slice(0,500)}});
  res.json({ok:true});
});
app.post("/api/push/unsubscribe",userOnly,async(req,res)=>{
  const endpoint=String(req.body?.endpoint||"");if(endpoint)await prisma.pushSubscription.updateMany({where:{endpoint},data:{active:false}});
  res.json({ok:true});
});
app.get("/api/account/appearance",userOnly,async(req,res)=>{
  const user=req.currentUser||await sessionUser(req);
  if(!user)return res.status(401).json({ok:false,message:"Non autorisé."});
  const permissions=permissionsObject(user);
  const raw=permissions.uiAppearance&&typeof permissions.uiAppearance==="object"?permissions.uiAppearance:{};
  const mode=["light","dark","auto"].includes(raw.mode)?raw.mode:"dark";
  const lightStart=/^\d{2}:\d{2}$/.test(raw.lightStart||"")?raw.lightStart:"07:00";
  const darkStart=/^\d{2}:\d{2}$/.test(raw.darkStart||"")?raw.darkStart:"19:00";
  res.json({ok:true,appearance:{mode,lightStart,darkStart,christmas2026:user.role==="ADMIN"&&raw.christmas2026===true}});
});
app.put("/api/account/appearance",userOnly,async(req,res)=>{
  const user=req.currentUser||await sessionUser(req);
  if(!user)return res.status(401).json({ok:false,message:"Non autorisé."});
  const incoming=req.body?.appearance||{};
  const mode=["light","dark","auto"].includes(incoming.mode)?incoming.mode:null;
  if(!mode)return res.status(400).json({ok:false,message:"Mode d'affichage invalide."});
  const validTime=v=>/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(String(v||""));
  const lightStart=validTime(incoming.lightStart)?incoming.lightStart:"07:00";
  const darkStart=validTime(incoming.darkStart)?incoming.darkStart:"19:00";
  const permissions=permissionsObject(user);
  const appearance={mode,lightStart,darkStart,christmas2026:user.role==="ADMIN"&&incoming.christmas2026===true};
  await prisma.user.update({where:{id:user.id},data:{permissions:{...permissions,uiAppearance:appearance}}});
  res.json({ok:true,appearance});
});
app.get("/api/account/module-preferences",userOnly,async(req,res)=>{
  if(!req.session?.userId)return res.json({ok:true,modules:[]});
  const user=await prisma.user.findUnique({where:{id:req.session.userId},select:{permissions:true}});
  const permissions=user?.permissions&&typeof user.permissions==="object"&&!Array.isArray(user.permissions)?user.permissions:{};
  let modules=Array.isArray(permissions.uiModules)?permissions.uiModules:[];
  if(req.currentUser?.role!=="ADMIN"){
    const allowed=new Set([...allowedModulesForUser(req.currentUser),"settings"]);
    modules=modules.filter(m=>allowed.has(m.id)).map(m=>({...m,visible:true}));
  }
  res.json({ok:true,modules});
});
app.put("/api/account/module-preferences",userOnly,async(req,res)=>{
  if(!req.session?.userId)return res.status(400).json({ok:false,message:"Compte utilisateur requis."});
  const allowed=new Set(["dashboard","events","planning","materialPlanning","inventory","longPlanning","documents","galleries","booths","collaborators","google","assistance","settings"]);
  const required=new Set(["dashboard","events","planning","materialPlanning","inventory","longPlanning","documents","galleries","assistance","settings"]);
  const incoming=Array.isArray(req.body?.modules)?req.body.modules:[];
  const seen=new Set();
  const modules=[];
  for(const item of incoming){
    const id=String(item?.id||"");
    if(!allowed.has(id)||seen.has(id))continue;
    seen.add(id);
    modules.push({id,order:modules.length,visible:required.has(id)?true:item?.visible!==false});
  }
  for(const id of allowed)if(!seen.has(id))modules.push({id,order:modules.length,visible:true});
  const user=await prisma.user.findUnique({where:{id:req.session.userId},select:{permissions:true}});
  const permissions=user?.permissions&&typeof user.permissions==="object"&&!Array.isArray(user.permissions)?user.permissions:{};
  const nextPermissions={...permissions,uiModules:modules};
  await prisma.user.update({where:{id:req.session.userId},data:{permissions:nextPermissions}});
  res.json({ok:true,modules});
});


app.get("/api/google/status", adminOnly, async (req, res) => {
  const calendar = await googleService.connection("calendar");
  const drive = await googleService.connection("drive");

  res.json({
    configured: googleService.configured(),

    calendarConnected: Boolean(calendar),
    calendarEmail: calendar?.googleEmail || null,
    defaultCalendarId:
      calendar?.defaultCalendarId ||
      process.env.GOOGLE_CALENDAR_ID ||
      "primary",
    defaultCalendarSummary:
      calendar?.defaultCalendarSummary || null,

    driveConnected: Boolean(drive),
    driveEmail: drive?.googleEmail || null,
    driveRootFolderId:
      drive?.driveRootFolderId ||
      process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID ||
      null,

    connected: Boolean(calendar || drive)
  });
});

app.get("/auth/google/start/:kind", adminOnly, (req, res) => {
  try {
    const kind = req.params.kind;

    if(kind !== "calendar" && kind !== "drive"){
      return res.status(400).send("Type de connexion Google invalide.");
    }

    console.log(`GOOGLE START: ${kind}`);

    const url = googleService.authUrl(req, kind);

    req.session.save(err => {
      if(err){
        console.error(`GOOGLE START ${kind}: erreur session =`, err);
        return res.status(500).send("Erreur session Google.");
      }

      console.log(`GOOGLE START ${kind}: redirection Google`);
      res.redirect(url);
    });

  } catch(err){
    console.error("OAuth Google :", err);
    res.status(500).send(
      `Configuration Google incomplète : ${err.message}`
    );
  }
});

app.get("/auth/google/start", adminOnly, (req, res) => {
  res.redirect("/auth/google/start/calendar");
});

app.get("/auth/google/callback", adminOnly, async (req, res) => {
  try {
    if(!req.query.code){
      return res.status(400).send("Code OAuth manquant.");
    }

    if(
      !req.query.state ||
      req.query.state !== req.session.googleOAuthState
    ){
      return res.status(400).send("État OAuth invalide.");
    }

    delete req.session.googleOAuthState;

    const result = await googleService.callback(
      req,
      req.query.code
    );

    res.redirect(
      `/?google=${encodeURIComponent(result.kind || "connected")}`
    );

  } catch(err){
    console.error("Callback Google :", err);
    res.status(500).send(
      `Connexion Google impossible : ${err.message}`
    );
  }
});

app.post("/api/google/disconnect/:kind", adminOnly, async (req, res) => {
  try {
    const kind = req.params.kind;

    if(kind !== "calendar" && kind !== "drive"){
      return res.status(400).json({
        ok:false,
        message:"Type de connexion Google invalide."
      });
    }

    await googleService.disconnect(kind);

    res.json({
      ok:true,
      kind
    });

  } catch (err) {
    console.error("Déconnexion Google :", err);

    res.status(500).json({
      ok:false,
      message:"Impossible de déconnecter Google."
    });
  }
});

app.post("/api/google/disconnect", adminOnly, async (req, res) => {
  try {
    await googleService.disconnect();

    res.json({
      ok:true
    });

  } catch (err) {
    console.error("Déconnexion Google :", err);

    res.status(500).json({
      ok:false,
      message:"Impossible de déconnecter Google."
    });
  }
});

app.get("/api/google/calendars", adminOnly, async (req, res) => {
  try {
    res.json({ ok: true, calendars: await googleService.listCalendars(req) });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

app.get("/api/google/drive-folders", adminOnly, async (req, res) => {
  try {
    res.json({ ok: true, folders: await googleService.listDriveFolders(req, req.query.parentId || "root") });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

app.post("/api/google/settings", adminOnly, async (req, res) => {
  try {
    const saved = await googleService.saveSettings(req.body || {});
    res.json({
      ok: true,
      defaultCalendarId: saved.defaultCalendarId,
      defaultCalendarSummary: saved.defaultCalendarSummary,
      driveRootFolderId: saved.driveRootFolderId
    });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

app.post("/api/events/:id/google-sync", adminOnly, async (req, res) => {
  try {
    const result = await googleService.syncEvent(req, req.params.id);
    if (!result.connected) return res.status(409).json({ ok: false, message: "Google n'est pas connectÃ©." });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

app.get("/api/dashboard", moduleViewOnly("dashboard"), async (req, res) => {
  const now = new Date();
  const today = new Date(now);
  today.setHours(0,0,0,0);

  // LP28 V8.5.16 : le statut EN COURS est manuel.
  // Les événements à venir restent limités à aujourd'hui -> dimanche 23:59.
  // Un événement démarré reste dans « En cours » jusqu'à l'action
  // « Prestation terminée », même si la semaine change.
  const sundayEnd = new Date(today);
  const daysUntilSunday = (7 - sundayEnd.getDay()) % 7;
  sundayEnd.setDate(sundayEnd.getDate() + daysUntilSunday);
  sundayEnd.setHours(23,59,59,999);

  const currentUser=req.currentUser||await sessionUser(req);
  const assignedDashboardWhere=currentUser?.role==="INTERVENANT"&&currentUser?.collaboratorId
    ? {OR:[
        {responsibleCollaboratorId:currentUser.collaboratorId},
        {installerCollaboratorId:currentUser.collaboratorId},
        {pickupCollaboratorId:currentUser.collaboratorId}
      ]}
    : {};
  const activeBookingWhere = {
    archived: false,
    ...assignedDashboardWhere,
    bookingStatus: { notIn: ["DECLINED", "CANCELLED", "COMPLETED"] }
  };

  const inProgressWhere = {
    ...activeBookingWhere,
    status: "IN_PROGRESS"
  };

  const upcomingWhere = {
    ...activeBookingWhere,
    eventDate: { gte: today, lte: sundayEnd },
    status: { notIn: ["COMPLETED", "IN_PROGRESS"] }
  };

  const [events, inProgress, upcoming, unsignedUpcomingContracts, activeGalleries, signedContracts, consumables] = await Promise.all([
    prisma.event.count({ where: { archived: false, ...assignedDashboardWhere } }),
    prisma.event.count({ where: inProgressWhere }),
    prisma.event.count({ where: upcomingWhere }),
    prisma.event.count({
      where: {
        ...upcomingWhere,
        contractStatus: { not: "SIGNED" }
      }
    }),
    prisma.event.count({
      where: {
        archived: false,
        ...assignedDashboardWhere,
        portalEnabled: true,
        bookingStatus: { notIn: ["DECLINED", "CANCELLED"] }
      }
    }),
    prisma.event.count({
      where: {
        archived: false,
        ...assignedDashboardWhere,
        contractStatus: "SIGNED"
      }
    }),
    prisma.consumable.findMany({ orderBy: { printer: "asc" } })
  ]);

  res.json({
    stats: {
      events,
      inProgress,
      upcoming,
      unsignedUpcomingContracts,
      activeGalleries,
      signedContracts,
      upcomingUntil: sundayEnd.toISOString()
    },
    consumables
  });
});

app.get("/api/materials", anyModuleViewOnly(["planning","materialPlanning"]), async (req, res) => {
  await ensureCatalog(prisma);
  const materials = await prisma.material.findMany({
    where: { active: true, bookingVisible: true },
    orderBy: [{ category: "asc" }, { name: "asc" }]
  });
  const unavailabilities = await prisma.materialUnavailability.findMany({
  where: {
    status: "ACTIVE",
    startAt: { lt: end },
    endAt: { gte: start }
  },
  include: {
    material: true
  },
  orderBy: {
    startAt: "asc"
  }
});
  res.json({ materials });
});

const MATERIAL_UNAVAILABILITY_REASONS = [
  "MAINTENANCE",
  "REPAIR",
  "BREAKDOWN",
  "CHECK",
  "CLEANING",
  "VACATION",
  "LOAN",
  "WAITING_PART",
  "OTHER"
];

app.get("/api/materials/:id/unavailabilities", adminOnly, async (req, res) => {
  const material = await prisma.material.findUnique({
    where: { id: req.params.id }
  });

  if (!material) {
    return res.status(404).json({
      ok: false,
      message: "Matériel introuvable."
    });
  }

  const items = await prisma.materialUnavailability.findMany({
    where: {
      materialId: material.id
    },
    orderBy: {
      startAt: "desc"
    }
  });

  res.json({
    ok: true,
    material,
    unavailabilities: items
  });
});

app.post("/api/materials/:id/unavailabilities", adminOnly, async (req, res) => {
  const material = await prisma.material.findUnique({
    where: { id: req.params.id }
  });

  if (!material) {
    return res.status(404).json({
      ok: false,
      message: "Matériel introuvable."
    });
  }

  const {
    startAt,
    endAt,
    reason,
    notes
  } = req.body || {};

  if (!startAt || !endAt) {
    return res.status(400).json({
      ok: false,
      message: "La date de début et la date de fin sont obligatoires."
    });
  }

  const start = new Date(startAt);
  const end = new Date(endAt);

  if (
    Number.isNaN(start.getTime()) ||
    Number.isNaN(end.getTime())
  ) {
    return res.status(400).json({
      ok: false,
      message: "Période d'indisponibilité invalide."
    });
  }

  if (end < start) {
    return res.status(400).json({
      ok: false,
      message: "La date de fin doit être postérieure à la date de début."
    });
  }

  if (!MATERIAL_UNAVAILABILITY_REASONS.includes(reason)) {
    return res.status(400).json({
      ok: false,
      message: "Motif d'indisponibilité invalide."
    });
  }

  if (
    reason === "OTHER" &&
    !String(notes || "").trim()
  ) {
    return res.status(400).json({
      ok: false,
      message: "Un commentaire est obligatoire pour le motif Autre."
    });
  }

  const conflicts = await prisma.event.findMany({
    where: {
      archived: false,
      materials: {
        some: {
          materialId: material.id
        }
      }
    },
    include: {
      materials: true
    },
    orderBy: {
      eventDate: "asc"
    }
  });

  const conflictingEvents = conflicts.filter(event => {
    const range = eventRangeFromRecord(event);

    return rangesOverlap(
      start,
      end,
      range.start,
      range.end
    );
  });

  const item = await prisma.materialUnavailability.create({
    data: {
      materialId: material.id,
      startAt: start,
      endAt: end,
      reason,
      notes: String(notes || "").trim() || null,
      status: "ACTIVE"
    }
  });

  res.json({
    ok: true,
    unavailability: item,
    conflicts: conflictingEvents.map(event => ({
      id: event.id,
      name: event.name,
      eventDate: event.eventDate
    }))
  });
});
app.get("/api/material-unavailabilities", anyModuleViewOnly(["planning","materialPlanning"]), async (req, res) => {
  const items = await prisma.materialUnavailability.findMany({
    include:{
      material:true
    },
    orderBy:{
      startAt:"desc"
    }
  });

  res.json({
    ok:true,
    unavailabilities:items
  });
});
app.patch("/api/material-unavailabilities/:id", adminOnly, async (req, res) => {
  const current = await prisma.materialUnavailability.findUnique({
    where: {
      id: req.params.id
    }
  });

  if (!current) {
    return res.status(404).json({
      ok: false,
      message: "Indisponibilité introuvable."
    });
  }

  const status = String(req.body?.status || "").trim();

  if (!["ACTIVE", "COMPLETED", "CANCELLED"].includes(status)) {
    return res.status(400).json({
      ok: false,
      message: "Statut invalide."
    });
  }

  const updated = await prisma.materialUnavailability.update({
    where: {
      id: current.id
    },
    data: {
      status
    }
  });

  res.json({
    ok: true,
    unavailability: updated
  });
});

app.delete("/api/material-unavailabilities/:id", adminOnly, async (req, res) => {
  const current = await prisma.materialUnavailability.findUnique({
    where: {
      id: req.params.id
    }
  });

  if (!current) {
    return res.status(404).json({
      ok: false,
      message: "Indisponibilité introuvable."
    });
  }

  await prisma.materialUnavailability.delete({
    where: {
      id: current.id
    }
  });

  res.json({
    ok: true
  });
});

require("./services/expenses")(app, prisma, adminOnly);
app.get("/api/consumables", adminOnly, async (req, res) => {
  await ensureCatalog(prisma);
  const consumables = await prisma.consumable.findMany({
    include: { movements: { orderBy: { createdAt: "desc" }, take: 20 } },
    orderBy: { printer: "asc" }
  });
  res.json({ consumables });
});

app.post("/api/consumables/:id/add-box", adminOnly, async (req, res) => {
  const item = await prisma.consumable.findUnique({ where: { id: req.params.id } });
  if (!item) return res.status(404).json({ ok: false, message: "Consommable introuvable." });

  const updated = await prisma.$transaction(async tx => {
    const c = await tx.consumable.update({
      where: { id: item.id },
      data: { currentUnits: { increment: item.unitsPerBox } }
    });
    await tx.stockMovement.create({
      data: {
        consumableId: item.id,
        quantity: item.unitsPerBox,
        reason: "Ajout d'un carton"
      }
    });
    return c;
  });

  res.json({ ok: true, consumable: updated });
});

app.get("/api/clients", adminOnly, async (req, res) => {
  const clients = await prisma.client.findMany({
    include: { _count: { select: { events: true } } },
    orderBy: [{ lastName: "asc" }, { firstName: "asc" }]
  });
  res.json({ clients });
});


app.post("/api/events/check-conflicts", adminOnly, async (req, res) => {
  const { date, time, pickupDate, pickupTime, materials, excludeEventId } = req.body || {};
  const conflicts = await findMaterialConflicts({
    date,
    time,
    pickupDate,
    pickupTime,
    materialNames: materials,
    excludeEventId: excludeEventId || null
  });
  res.json({ ok: true, conflicts });
});


// === LP28 V8.5.8 - Planning familial sécurisé ===
const FAMILY_PLANNING_EMAIL = String(process.env.FAMILY_PLANNING_EMAIL || "").trim().toLowerCase();
const FAMILY_PLANNING_PASSWORD = String(process.env.FAMILY_PLANNING_PASSWORD || "");
function familyPlanningOnly(req,res,next){
  if(req.session?.familyPlanning === true) return next();
  return res.status(401).json({ok:false,message:"Non autorisé."});
}
app.get("/api/family-planning/session",(req,res)=>res.json({authenticated:Boolean(req.session?.familyPlanning)}));
app.post("/api/family-planning/login",(req,res)=>{
  const email=String(req.body?.email||"").trim().toLowerCase();
  const password=String(req.body?.password||"");
  if(!FAMILY_PLANNING_EMAIL || !FAMILY_PLANNING_PASSWORD) return res.status(503).json({ok:false,message:"Accès planning familial non configuré."});
  if(email!==FAMILY_PLANNING_EMAIL || password!==FAMILY_PLANNING_PASSWORD) return res.status(401).json({ok:false,message:"Identifiants incorrects."});
  req.session.familyPlanning=true;
  req.session.familyPlanningEmail=email;
  req.session.save(err=>err?res.status(500).json({ok:false,message:"Impossible d'enregistrer la session."}):res.json({ok:true,authenticated:true}));
});
app.post("/api/family-planning/logout",(req,res)=>{ delete req.session.familyPlanning; delete req.session.familyPlanningEmail; req.session.save(()=>res.json({ok:true})); });

function familyEventDto(e){ return {
  id:e.id,name:e.name,type:e.type,date:e.eventDate.toISOString().slice(0,10),time:e.installTime,
  pickupDate:e.pickupDate?e.pickupDate.toISOString().slice(0,10):null,pickupTime:e.pickupTime,
  address:e.address,archived:e.archived,bookingStatus:e.bookingStatus,materials:(e.materials||[]).map(x=>x.material?.name).filter(Boolean)
};}
app.get("/api/family-planning/data",familyPlanningOnly,async(req,res)=>{
  const [events,blocks]=await Promise.all([
    prisma.event.findMany({where:{archived:false,bookingStatus:{notIn:["DECLINED","CANCELLED"]}},include:{materials:{include:{material:true}}},orderBy:{eventDate:"asc"}}),
    prisma.materialUnavailability.findMany({where:{status:"ACTIVE",reason:"VACATION",notes:{startsWith:"FAMILY_PLANNING|"}},orderBy:{startAt:"asc"}})
  ]);
  // Un blocage familial est créé pour chaque matériel bloquant. Pour l'interface,
  // on les regroupe en une seule période afin d'éviter une carte par matériel.
  const groupedBlocks=[];
  const seen=new Set();
  for(const b of blocks){
    const rawNotes=String(b.notes||"");
    const key=`${new Date(b.startAt).toISOString()}|${new Date(b.endAt).toISOString()}|${rawNotes}`;
    if(seen.has(key)) continue;
    seen.add(key);
    groupedBlocks.push({id:b.id,startAt:b.startAt,endAt:b.endAt,notes:rawNotes.replace(/^FAMILY_PLANNING\|/,"")});
  }
  res.json({ok:true,events:events.map(familyEventDto),blocks:groupedBlocks});
});

// Disponibilités personnelles administrateur : privées, indépendantes du stock et des blocages familiaux.
require("./services/personalAvailabilityRoutes")(app, prisma, adminOnly);

// Planning Admin : mêmes blocages familiaux, sans exposer le motif privé.
function canManageFamilyPlanningAccount(user){
  if(!user)return false;
  if(user.role==="ADMIN")return true;
  const email=String(user.email||"").trim().toLowerCase();
  if(FAMILY_PLANNING_EMAIL && email===FAMILY_PLANNING_EMAIL)return true;
  const identity=`${user.firstName||""} ${user.name||""}`.toLowerCase();
  return identity.includes("lydie");
}

app.get("/api/account/family-planning/blocks",userOnly,async(req,res)=>{
  const user=req.currentUser||await sessionUser(req);
  const canManage=canManageFamilyPlanningAccount(user);
  const blocks=await prisma.materialUnavailability.findMany({
    where:{status:"ACTIVE",reason:"VACATION",notes:{startsWith:"FAMILY_PLANNING|"}},
    orderBy:{startAt:"asc"}
  });
  const grouped=[]; const seen=new Set();
  for(const b of blocks){
    const key=`${new Date(b.startAt).toISOString()}|${new Date(b.endAt).toISOString()}|${String(b.notes||"")}`;
    if(seen.has(key)) continue; seen.add(key);
    const privateNote=String(b.notes||"").replace(/^FAMILY_PLANNING\|/,"");
    grouped.push({id:b.id,startAt:b.startAt,endAt:b.endAt,label:"NON RÉSERVABLE",notes:canManage?privateNote:""});
  }
  res.json({ok:true,canManage,blocks:grouped});
});

app.post("/api/account/family-planning/blocks",userOnly,async(req,res)=>{
  const user=req.currentUser||await sessionUser(req);
  if(!canManageFamilyPlanningAccount(user))return res.status(403).json({ok:false,message:"Ce compte ne peut pas bloquer le planning."});
  const startDate=String(req.body?.startDate||""); const endDate=String(req.body?.endDate||""); const note=String(req.body?.notes||"").trim();
  const start=new Date(`${startDate}T00:00:00`); const end=new Date(`${endDate}T23:59:59`);
  if(Number.isNaN(start.getTime())||Number.isNaN(end.getTime())||end<start) return res.status(400).json({ok:false,message:"Période invalide."});
  await ensureCatalog(prisma);
  const materials=await prisma.material.findMany({where:{active:true,blocksPlanning:true}});
  if(!materials.length)return res.status(400).json({ok:false,message:"Aucun matériel bloquant n'est configuré."});
  const created=await prisma.$transaction(materials.map(m=>prisma.materialUnavailability.create({data:{materialId:m.id,startAt:start,endAt:end,reason:"VACATION",notes:`FAMILY_PLANNING|${note}`,status:"ACTIVE"}})));
  const actor=user?.firstName||user?.name||"Lydie";
  const sameDay=startDate===endDate;
  await addNotification({title:"⛔ Date bloquée dans le planning",message:`${actor} a bloqué ${sameDay?`le ${frDateShort(start)}`:`du ${frDateShort(start)} au ${frDateShort(end)}`}${note?` — Motif : ${note}`:" — Sans motif renseigné"}.`,type:"WARNING",source:"FAMILY_DATE_BLOCKED",audience:"ADMIN"}).catch(err=>console.error("Notification blocage planning compte :",err));
  res.json({ok:true,count:created.length});
});

app.delete("/api/account/family-planning/blocks/:id",userOnly,async(req,res)=>{
  const user=req.currentUser||await sessionUser(req);
  if(!canManageFamilyPlanningAccount(user))return res.status(403).json({ok:false,message:"Ce compte ne peut pas libérer le planning."});
  const first=await prisma.materialUnavailability.findUnique({where:{id:req.params.id}});
  if(!first||first.reason!=="VACATION"||!String(first.notes||"").startsWith("FAMILY_PLANNING|"))return res.status(404).json({ok:false,message:"Blocage introuvable."});
  const note=String(first.notes||"");
  await prisma.materialUnavailability.deleteMany({where:{reason:"VACATION",notes:note,startAt:first.startAt,endAt:first.endAt}});
  const actor=user?.firstName||user?.name||"Lydie";
  const privateNote=note.replace(/^FAMILY_PLANNING\|/,"").trim();
  await addNotification({title:"✅ Date libérée dans le planning",message:`${actor} a libéré ${frDateShort(first.startAt)}${frDateShort(first.startAt)!==frDateShort(first.endAt)?` au ${frDateShort(first.endAt)}`:""}${privateNote?` — Motif précédent : ${privateNote}`:""}.`,type:"SUCCESS",source:"FAMILY_DATE_RELEASED",audience:"ADMIN"}).catch(err=>console.error("Notification libération planning compte :",err));
  res.json({ok:true});
});

app.post("/api/family-planning/blocks",familyPlanningOnly,async(req,res)=>{
  const startDate=String(req.body?.startDate||""); const endDate=String(req.body?.endDate||""); const note=String(req.body?.notes||"").trim();
  const start=new Date(`${startDate}T00:00:00`); const end=new Date(`${endDate}T23:59:59`);
  if(Number.isNaN(start.getTime())||Number.isNaN(end.getTime())||end<start) return res.status(400).json({ok:false,message:"Période invalide."});
  await ensureCatalog(prisma);
  const materials=await prisma.material.findMany({where:{active:true,blocksPlanning:true}});
  if(!materials.length) return res.status(400).json({ok:false,message:"Aucun matériel bloquant n'est configuré."});
  const created=await prisma.$transaction(materials.map(m=>prisma.materialUnavailability.create({data:{materialId:m.id,startAt:start,endAt:end,reason:"VACATION",notes:`FAMILY_PLANNING|${note}`,status:"ACTIVE"}})));

  const familyUser=await familyPlanningNotificationUser();
  const actor=familyUser?.firstName||familyUser?.name||"Lydie";
  const sameDay=startDate===endDate;
  await addNotification({
    title:"⛔ Date bloquée dans le planning",
    message:`${actor} a bloqué ${sameDay?`le ${frDateShort(start)}`:`du ${frDateShort(start)} au ${frDateShort(end)}`}${note?` — Motif : ${note}`:" — Sans motif renseigné"}.`,
    type:"WARNING",
    source:"FAMILY_DATE_BLOCKED",
    audience:"ADMIN"
  }).catch(err=>console.error("Notification blocage planning familial :",err));

  res.json({ok:true,count:created.length});
});
app.delete("/api/family-planning/blocks/:id",familyPlanningOnly,async(req,res)=>{
  const first=await prisma.materialUnavailability.findUnique({where:{id:req.params.id}});
  if(!first || first.reason!=="VACATION" || !String(first.notes||"").startsWith("FAMILY_PLANNING|")) return res.status(404).json({ok:false,message:"Blocage familial introuvable."});
  const note=String(first.notes||"");
  await prisma.materialUnavailability.deleteMany({where:{reason:"VACATION",notes:note,startAt:first.startAt,endAt:first.endAt}});

  const familyUser=await familyPlanningNotificationUser();
  const actor=familyUser?.firstName||familyUser?.name||"Lydie";
  const privateNote=note.replace(/^FAMILY_PLANNING\|/,"").trim();
  await addNotification({
    title:"✅ Date libérée dans le planning",
    message:`${actor} a libéré ${frDateShort(first.startAt)}${frDateShort(first.startAt)!==frDateShort(first.endAt)?` au ${frDateShort(first.endAt)}`:""}${privateNote?` — Motif précédent : ${privateNote}`:""}.`,
    type:"SUCCESS",
    source:"FAMILY_DATE_RELEASED",
    audience:"ADMIN"
  }).catch(err=>console.error("Notification libération planning familial :",err));

  res.json({ok:true});
});
// === fin Planning familial ===

app.get("/api/events", anyModuleViewOnly(["events","planning","materialPlanning"]), async (req, res) => {
  const currentUser=req.currentUser||await sessionUser(req);
  const assignedWhere=currentUser?.role==="INTERVENANT"&&currentUser?.collaboratorId
    ? {OR:[
        {responsibleCollaboratorId:currentUser.collaboratorId},
        {installerCollaboratorId:currentUser.collaboratorId},
        {pickupCollaboratorId:currentUser.collaboratorId}
      ]}
    : {};
  const events = await prisma.event.findMany({
    where:assignedWhere,
    include: {
  client: true,
  printer: true,

  materials: {
    include: {
      material: true
    }
  },

  collaboratorActions: {
  include: {
    collaborator: true
  },
  orderBy: {
    createdAt: "desc"
  }
},
  collaboratorAccesses: true
},
    orderBy: { eventDate: "desc" }
  });

  res.json({
    events: events.map(e => {
      const access=currentUser?.role==="INTERVENANT"&&currentUser?.collaboratorId
        ? (e.collaboratorAccesses||[]).find(a=>a.collaboratorId===currentUser.collaboratorId&&a.active)
        : null;
      const gifted=eventIsGifted(e);
      const prep=e?.preparation&&typeof e.preparation==="object"?e.preparation:{};
      const savedMissionPermissions=prep?.collaboratorPermissions&&typeof prep.collaboratorPermissions==="object"
        ? prep.collaboratorPermissions
        : {};
      const isAssignedIntervenant=currentUser?.role==="INTERVENANT"&&currentUser?.collaboratorId&&[
        e.responsibleCollaboratorId,e.installerCollaboratorId,e.pickupCollaboratorId
      ].filter(Boolean).includes(currentUser.collaboratorId);
      const missionAllowsBalance=savedMissionPermissions.canSeeBalance!==undefined
        ? savedMissionPermissions.canSeeBalance===true
        : access?.canSeeBalance===true;
      const canSeeOperationalBalance=currentUser?.role==="ADMIN" || Boolean(isAssignedIntervenant&&missionAllowsBalance&&!gifted);
      return ({
      id: e.id,
      name: e.name,
      type: e.type,
      date: e.eventDate.toISOString().slice(0,10),
      time: e.installTime,
      pickupDate: e.pickupDate ? e.pickupDate.toISOString().slice(0,10) : null,
      pickupTime: e.pickupTime,
      address: e.address,
      guestCount: e.guestCount,
      organizerName: e.organizerName,
      organizerPhone: e.organizerPhone,
      organizerEmail: e.organizerEmail,
totalPrice: currentUser?.role==="ADMIN" && e.totalPrice != null ? Number(e.totalPrice) : null,
deposit: currentUser?.role==="ADMIN" && e.deposit != null ? Number(e.deposit) : null,
balance: currentUser?.role==="ADMIN" ? (e.balancePaid ? 0 : (e.balance != null ? Number(e.balance) : null)) : null,
operationalBalance: canSeeOperationalBalance ? eventOperationalRemaining(e) : null,
canSeeOperationalBalance,
customPrintCount: e.customPrintCount != null ? Number(e.customPrintCount) : "",
customPrintPrice: currentUser?.role==="ADMIN" && e.customPrintPrice != null ? Number(e.customPrintPrice) : null,

      responsibleCollaboratorId: e.responsibleCollaboratorId,
installerCollaboratorId: e.installerCollaboratorId,
pickupCollaboratorId: e.pickupCollaboratorId,

collaboratorActions: (e.collaboratorActions || []).map(a => ({
  id: a.id,
  action: a.action,
  createdAt: a.createdAt,
  collaborator: a.collaborator
    ? {
        firstName: a.collaborator.firstName,
        lastName: a.collaborator.lastName
      }
    : null
})),

      materials: e.materials.map(x => x.material.name),
      payments: currentUser?.role==="ADMIN" ? {
        depositPaid: e.depositPaid,
        balancePaid: e.balancePaid,
        cautionReceived: e.cautionReceived,
        cautionReturned: e.cautionReturned
      } : null,
      operationalBalancePaid: canSeeOperationalBalance ? Boolean(e.balancePaid) : null,
      bookingStatus: e.bookingStatus,
      optionUntil: e.optionUntil ? e.optionUntil.toISOString().slice(0,10) : null,
      sceneJets: e.sceneJets,
      portalEnabled: e.portalEnabled,
      guestUploadEnabled: e.guestUploadEnabled,
      guestVideoEnabled: e.guestVideoEnabled,
      guestUploadModerated: e.guestUploadModerated,
      portalExpiresAt: e.portalExpiresAt ? e.portalExpiresAt.toISOString().slice(0,10) : null,
      portalPassword: e.portalPassword,
      fotoshareUrl: e.fotoshareUrl,
      frameSource: e.frameSource,
      frameStatus: e.frameStatus,
      preparation: currentUser?.role==="ADMIN" ? e.preparation : {...(e.preparation||{}),gifted:false},
      notes: e.notes,
archived: e.archived,
status: e.status,

contractStatus: e.contractStatus,
contractSignedAt: e.contractSignedAt,
contractSignerName: e.contractSignerName,
contractSignerEmail: e.contractSignerEmail,

client: e.client ? {
  id: e.client.id,
  firstName: e.client.firstName,
  lastName: e.client.lastName,
  email: e.client.email,
  phone: e.client.phone
} : null,

googleCalendarEventId: e.googleCalendarEventId,
googleCalendarId: e.googleCalendarId,
googleDriveFolderId: e.googleDriveFolderId,
      printerId: e.printerId || null,
      printer: e.printer ? {
        id: e.printer.id,
        name: e.printer.name,
        model: e.printer.model,
        remainingPrints: e.printer.remainingPrints,
        loadedCapacity: e.printer.loadedCapacity
      } : null
    })})
  });
});
app.patch("/api/events/:id/start", requireEventAction("start"), async (req,res)=>{
  try{
    const event = await prisma.event.findUnique({
      where:{id:req.params.id}
    });

    if(!event){
      return res.status(404).json({
        ok:false,
        message:"Événement introuvable."
      });
    }

    if(event.archived){
      return res.status(409).json({
        ok:false,
        message:"Impossible de démarrer un événement archivé."
      });
    }

    if(["DECLINED","CANCELLED","COMPLETED"].includes(event.bookingStatus) || event.status==="COMPLETED"){
      return res.status(409).json({
        ok:false,
        message:"Cet événement ne peut pas être démarré dans son statut actuel."
      });
    }

    const updated = await prisma.event.update({
      where:{id:event.id},
      data:{status:"IN_PROGRESS"}
    });

    await addNotification({
      title:"▶️ Événement commencé",
      message:`${event.name || "Événement"} — la prestation vient d'être passée en cours.`,
      type:"INFO",source:"EVENT_STARTED",audience:"ADMIN",eventId:event.id
    }).catch(err=>console.error("Notification début événement :",err));

    res.json({
      ok:true,
      id:updated.id,
      status:updated.status,
      bookingStatus:updated.bookingStatus
    });

  }catch(err){
    console.error("Début de prestation :",err);

    res.status(500).json({
      ok:false,
      message:"Impossible de démarrer la prestation."
    });
  }
});

app.patch("/api/events/:id/complete", requireEventAction("complete"), async (req,res)=>{
  try{
    const event = await prisma.event.findUnique({
      where:{id:req.params.id}
    });

    if(!event){
      return res.status(404).json({
        ok:false,
        message:"Événement introuvable."
      });
    }

    const updated = await prisma.event.update({
      where:{id:event.id},
      data:{
        status:"COMPLETED",
        bookingStatus:"COMPLETED"
      }
    });

    res.json({
      ok:true,
      id:updated.id,
      status:updated.status,
      bookingStatus:updated.bookingStatus
    });

  }catch(err){
    console.error("Fin de prestation :",err);

    res.status(500).json({
      ok:false,
      message:"Impossible de terminer la prestation."
    });
  }
});
app.get("/api/events/:id/contract.pdf", userOnly, async (req, res) => {
  try {
    const currentUser=req.currentUser||await sessionUser(req);

    const event = await prisma.event.findUnique({
      where: { id: req.params.id },
      include: {
        client: true,
        materials: { include: { material: true } },
        collaboratorAccesses: true
      }
    });

    if (!event) {
      return res.status(404).json({
        ok: false,
        message: "Événement introuvable."
      });
    }

    if(currentUser?.role!=="ADMIN"){
      if(currentUser?.role!=="INTERVENANT" || !currentUser?.collaboratorId){
        return res.status(403).json({
          ok:false,
          message:"Contrat non autorisé pour ce compte."
        });
      }

      const assignedIds=[
        event.responsibleCollaboratorId,
        event.installerCollaboratorId,
        event.pickupCollaboratorId
      ].filter(Boolean);

      if(!assignedIds.includes(currentUser.collaboratorId)){
        return res.status(403).json({
          ok:false,
          message:"Cette prestation ne t'est pas attribuée."
        });
      }

      const access=(event.collaboratorAccesses||[])
        .find(a=>a.collaboratorId===currentUser.collaboratorId&&a.active);

      const permissions=effectiveCollaboratorPermissions(event,access);

      if(!permissions.canSeeContract){
        return res.status(403).json({
          ok:false,
          message:"Contrat non autorisé pour cette mission."
        });
      }
    }

    const pdf = await contractService.generateContractPdf(event);

    const safeName = String(event.name || "contrat")
      .replace(/[^a-z0-9_-]+/gi, "_")
      .replace(/^_+|_+$/g, "");

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="Contrat_${safeName || "evenement"}${event.contractStatus==="SIGNED"?"_signe":""}.pdf"`
    );

    res.send(pdf);

  } catch (err) {
    console.error("Génération contrat PDF compte connecté :", err);

    res.status(500).json({
      ok: false,
      message: "Impossible de générer le contrat."
    });
  }
});
// ======================================================
// SIGNATURE ELECTRONIQUE DES CONTRATS
// ======================================================

// Nature du client pour le parcours de signature (indépendante du thème de l'événement).
// Anciennes fiches : déduction prudente, modifiable depuis LP28 Admin.
function getContractClientCategory(event){
  const prep=event?.preparation && typeof event.preparation==="object" ? event.preparation : {};
  const explicit=String(prep.clientCategory||"").trim().toUpperCase();
  if(["PARTICULIER","ASSOCIATION","ENTREPRISE","ADMINISTRATION"].includes(explicit))return explicit;
  const eventType=String(event?.type||"").trim().toUpperCase();
  if(["ASSOCIATION","ENTREPRISE","ADMINISTRATION"].includes(eventType))return eventType;
  if(prep.clientEstablishment || prep.clientLegalName || prep.clientSiret)return "ENTREPRISE";
  return "PARTICULIER";
}

function contractHash(event) {
  const contractData = {
    name: event.name || null,
    type: event.type || null,

    eventDate: event.eventDate
      ? new Date(event.eventDate).toISOString()
      : null,

    installTime: event.installTime || null,

    pickupDate: event.pickupDate
      ? new Date(event.pickupDate).toISOString()
      : null,

    pickupTime: event.pickupTime || null,
    address: event.address || null,

    organizerName: event.organizerName || null,
    organizerEmail: event.organizerEmail || null,
    organizerPhone: event.organizerPhone || null,

    totalPrice:
      event.totalPrice != null
        ? String(event.totalPrice)
        : null,

    deposit:
      event.deposit != null
        ? String(event.deposit)
        : null,

    balance:
      event.balance != null
        ? String(event.balance)
        : null,

    balancePaid: Boolean(event.balancePaid),

    customPrintCount: event.customPrintCount || null,

    customPrintPrice:
      event.customPrintPrice != null
        ? String(event.customPrintPrice)
        : null,

    frameSource: event.frameSource || "NONE",
    frameStatus: event.frameStatus || "NOT_REQUIRED",
    framePricing: event.preparation?.framePricing || null,
    framePrice: event.preparation?.framePrice != null
      ? String(event.preparation.framePrice)
      : null,
    animatorJohan: event.preparation?.animatorJohan === true,
    animatorJohanPrice: event.preparation?.animatorJohanPrice != null ? String(event.preparation.animatorJohanPrice) : null,

    clientIdentity: {
      firstName: event.preparation?.clientFirstName || null,
      establishment: event.preparation?.clientEstablishment || null,
      legalName: event.preparation?.clientLegalName || null,
      siret: event.preparation?.clientSiret || null,
      siren: event.preparation?.clientSiren || null,
      establishmentAddress: event.preparation?.clientEstablishmentAddress || null
    },

    client: event.client
      ? {
          firstName: event.client.firstName || null,
          lastName: event.client.lastName || null,
          address: event.client.address || null,
          phone: event.client.phone || null,
          email: event.client.email || null
        }
      : null,

    materials: (event.materials || [])
      .map(x => ({
        name: x.material?.name || x.name || null,
        quantity: x.quantity || 1
      }))
      .sort((a,b)=>
        String(a.name).localeCompare(String(b.name))
      )
  };

  // Ne pas modifier l'empreinte des contrats antérieurs non concernés.
  const printOverageTerms = contractService.getPrintOverageTerms(event);
  if(printOverageTerms) contractData.printOverage = printOverageTerms;
  const portraitIA = contractService.getPortraitIATerms(event);
  if(portraitIA) contractData.portraitIA = portraitIA;

  return crypto
    .createHash("sha256")
    .update(JSON.stringify(contractData))
    .digest("hex");
}


// Générer / récupérer le lien sécurisé de signature
app.post("/api/events/:id/contract-signature-link", adminOnly, async (req, res) => {
  try {

    const event = await prisma.event.findUnique({
      where: {
        id: req.params.id
      },
      include: {
        client: true,
        materials: {
          include: {
            material: true
          }
        }
      }
    });

    if (!event) {
      return res.status(404).json({
        ok: false,
        message: "Événement introuvable."
      });
    }

    const currentHash = contractHash(event);

    // Un contrat déjà signé ne doit pas être remplacé silencieusement.
    if (event.contractStatus === "SIGNED") {
      return res.status(409).json({
        ok: false,
        message: "Ce contrat est déjà signé."
      });
    }

    // Si le contrat envoyé correspond toujours aux données actuelles,
    // on réutilise le même lien au lieu d'en créer un nouveau.
    if (
      event.contractStatus === "SENT" &&
      event.contractToken &&
      event.contractDocumentHash === currentHash
    ) {
      return res.json({
        ok: true,
        status: event.contractStatus,
        signatureUrl:
          `${appBaseUrl(req)}/signature/${event.contractToken}`,
        generatedAt: event.contractGeneratedAt,
        reused: true
      });
    }

    // Vérifie aussi que le PDF peut bien être généré avant de créer le lien.
    await contractService.generateContractPdf(event);
    const hash = currentHash;

    const token =
      event.contractToken ||
      crypto.randomBytes(24).toString("hex");

    const updated = await prisma.event.update({
      where: {
        id: event.id
      },
      data: {
        contractToken: token,
        contractStatus: "SENT",
        contractGeneratedAt: new Date(),
        contractDocumentHash: hash,

        // Une nouvelle génération annule une éventuelle
        // signature incomplète précédente.
        contractSignedAt: null,
        contractSignerName: null,
        contractSignerEmail: null,
        contractSignerRole: null,
        contractSignatureData: null
      }
    });

    const signatureUrl =
      `${appBaseUrl(req)}/signature/${updated.contractToken}`;

    res.json({
      ok: true,
      status: updated.contractStatus,
      signatureUrl,
      generatedAt: updated.contractGeneratedAt
    });

  } catch (err) {

    console.error("Création lien signature contrat :", err);

    res.status(500).json({
      ok: false,
      message: "Impossible de préparer le contrat à signer."
    });
  }
});


// Informations publiques du contrat à signer
app.get("/api/contract-signature/:token", async (req, res) => {
  try {

    const event = await prisma.event.findUnique({
      where: {
        contractToken: req.params.token
      },
      include: {
        client: true,
        materials: {
          include: {
            material: true
          }
        }
      }
    });

    if (!event) {
      return res.status(404).json({
        ok: false,
        message: "Lien de signature invalide."
      });
    }

    res.json({
      ok: true,

      status: event.contractStatus,

      event: {
        name: event.name,
        type: event.type,
        date: event.eventDate,
        address: event.address,

        organizerName:
          event.organizerName ||
          [
            event.client?.firstName,
            event.client?.lastName
          ].filter(Boolean).join(" "),

        organizerEmail:
          event.organizerEmail ||
          event.client?.email ||
          "",

        totalPrice:
          event.totalPrice != null
            ? Number(event.totalPrice)
            : null
      },

      generatedAt: event.contractGeneratedAt,
      signedAt: event.contractSignedAt,
      signerName: event.contractSignerName,
      signerEmail: event.contractSignerEmail,
      signerRole: event.contractSignerRole,
      clientCategory: getContractClientCategory(event),

      contractPdfUrl:
        `/api/contract-signature/${encodeURIComponent(req.params.token)}/contract.pdf`
    });

  } catch (err) {

    console.error("Lecture contrat signature :", err);

    res.status(500).json({
      ok: false,
      message: "Impossible d'ouvrir le contrat."
    });
  }
});


// PDF correspondant exactement au contrat préparé
app.get("/api/contract-signature/:token/contract.pdf", async (req, res) => {
  try {

    const event = await prisma.event.findUnique({
      where: {
        contractToken: req.params.token
      },
      include: {
        client: true,
        materials: {
          include: {
            material: true
          }
        }
      }
    });

    if (!event) {
      return res.status(404).json({
        ok: false,
        message: "Contrat introuvable."
      });
    }

    const currentHash = contractHash(event);

    // Le contrat a été modifié après création du lien.
    if (
      event.contractDocumentHash &&
      currentHash !== event.contractDocumentHash
    ) {
      return res.status(409).json({
        ok: false,
        message:
          "Le contrat a été modifié depuis la création du lien. " +
          "Un nouveau lien de signature doit être généré."
      });
    }

    const pdf = await contractService.generateContractPdf(event);

    res.setHeader(
      "Content-Type",
      "application/pdf"
    );

    res.setHeader(
      "Content-Disposition",
      'inline; filename="Contrat_a_signer.pdf"'
    );

    res.send(pdf);

  } catch (err) {

    console.error("PDF signature contrat :", err);

    res.status(500).json({
      ok: false,
      message: "Impossible d'afficher le contrat."
    });
  }
});


// Enregistrement de la signature
app.post("/api/contract-signature/:token/sign", async (req, res) => {
  try {

    const signerName =
      String(req.body?.signerName || "").trim();

    const signerEmail =
      String(req.body?.signerEmail || "").trim();

    const signerRole = String(req.body?.signerRole || "").trim();

    const signatureData =
      String(req.body?.signatureData || "");

    if (!signerName) {
      return res.status(400).json({
        ok: false,
        message: "Le nom du signataire est obligatoire."
      });
    }

    if (!signatureData.startsWith("data:image/")) {
      return res.status(400).json({
        ok: false,
        message: "Signature invalide."
      });
    }

    // Protection contre des données anormalement volumineuses
    if (signatureData.length > 1500000) {
      return res.status(413).json({
        ok: false,
        message: "La signature est trop volumineuse."
      });
    }

    const event = await prisma.event.findUnique({
      where: {
        contractToken: req.params.token
      },
      include: {
        client: true,
        materials: {
          include: {
            material: true
          }
        }
      }
    });

    if (!event) {
      return res.status(404).json({
        ok: false,
        message: "Lien de signature invalide."
      });
    }

    if (event.contractStatus === "SIGNED") {
      return res.status(409).json({
        ok: false,
        message: "Ce contrat a déjà été signé."
      });
    }

    const clientCategory=getContractClientCategory(event);
    const requiresRole=clientCategory!=="PARTICULIER";
    const allowedSignerRoles=clientCategory==="ASSOCIATION"
      ? ["Président(e)","Vice-président(e)","Secrétaire","Trésorier(ère)","Membre du bureau","Autre représentant habilité"]
      : ["Gérant(e)","Dirigeant(e)","Directeur(trice)","Responsable","Représentant légal","Autre représentant habilité"];
    if(requiresRole && !allowedSignerRoles.includes(signerRole)){
      return res.status(400).json({ok:false,message:"Merci de préciser une fonction de signataire valide."});
    }

    const currentHash = contractHash(event);

if (
  !event.contractDocumentHash ||
  currentHash !== event.contractDocumentHash
) {
      return res.status(409).json({
        ok: false,
        message:
          "Le contrat a été modifié. Un nouveau lien de signature est nécessaire."
      });
    }

    // HORODATAGE SERVEUR
    const signedAt = new Date();

    await prisma.event.update({
      where: {
        id: event.id
      },
      data: {
        contractStatus: "SIGNED",
        contractSignedAt: signedAt,
        contractSignerName: signerName,
        contractSignerEmail: signerEmail || null,
        contractSignerRole: requiresRole ? signerRole : null,
        contractSignatureData: signatureData
      }
    });

    await addNotification({title:"✅ Contrat signé",message:`${event.name||"Événement"} — contrat signé par ${signerName}.`,type:"SUCCESS",source:"CONTRACT_SIGNED",audience:"ADMIN",eventId:event.id}).catch(err=>console.error("Notification contrat signé :",err));
    res.json({
      ok: true,
      status: "SIGNED",
      signedAt
    });

  } catch (err) {

    console.error("Signature contrat :", err);

    res.status(500).json({
      ok: false,
      message: "Impossible d'enregistrer la signature."
    });
  }
});

app.post("/api/events", adminOnly, async (req, res) => {
  const b = req.body || {};
  if (!String(b.name || "").trim() || !b.date) {
    return res.status(400).json({ ok: false, message: "Le nom et la date sont obligatoires." });
  }

  if(b.preparation?.printOverage === true && !contractService.getPrintOverageTerms(b)){
    return res.status(400).json({ok:false,message:"Le forfait évolutif nécessite une seule borne et le forfait 100 impressions."});
  }

  let clientId = null;
  const organizerName = String(b.organizerName || "").trim();

  if (organizerName) {
    const parts = organizerName.split(/\s+/);
    const firstName = parts.length > 1 ? parts.shift() : null;
    const lastName = parts.join(" ") || organizerName;

    const client = await prisma.client.create({
      data: {
        firstName,
        lastName,
        email: String(b.organizerEmail || "").trim() || null,
        phone: String(b.organizerPhone || "").trim() || null,
        address: String(b.address || "").trim() || null
      }
    });
    clientId = client.id;
  }

  const selected = Array.isArray(b.materials) ? b.materials : [];

  const conflicts = await findMaterialConflicts({
    date: b.date,
    time: b.time,
    pickupDate: b.pickupDate,
    pickupTime: b.pickupTime,
    materialNames: selected,
    sceneJets: b.sceneJets
  });

  if (conflicts.length) {
    return res.status(409).json({
      ok: false,
      error: "material_conflict",
      message: "Ressource indisponible sur cette pÃ©riode.",
      conflicts
    });
  }

  const materials = await ensureSelectedMaterials(prisma, selected);

  const printCount = plannedPrints(
  selected,
  b.customPrintCount
);
  const printerChoice = b.printerId === "NONE" ? {printer:null,warning:null} : await choosePrinterForEvent({
    date:b.date,time:b.time,pickupDate:b.pickupDate,pickupTime:b.pickupTime,planned:printCount,requestedPrinterId:b.printerId||null
  });

  if(printCount > 0 && b.printerId !== "NONE" && !printerChoice.printer){
    return res.status(409).json({
      ok:false,
      error:"printer_conflict",
      message:printerChoice.warning || "Aucune imprimante disponible sur cette pÃ©riode."
    });
  }

  const event = await prisma.event.create({
    data: {
      name: String(b.name).trim(),
      type: String(b.type || "").trim() || null,
      eventDate: new Date(`${b.date}T12:00:00`),
      installTime: String(b.time || "").trim() || null,
      pickupDate: b.pickupDate ? new Date(`${b.pickupDate}T12:00:00`) : null,
      pickupTime: String(b.pickupTime || "").trim() || null,
      address: String(b.address || "").trim() || null,
      guestCount: b.guestCount ? Number(b.guestCount) : null,
      organizerName: organizerName || null,
      organizerEmail: String(b.organizerEmail || "").trim() || null,
      organizerPhone: String(b.organizerPhone || "").trim() || null,
      responsibleCollaboratorId:
  String(b.responsibleCollaboratorId || "").trim() || null,

installerCollaboratorId:
  String(b.installerCollaboratorId || "").trim() || null,

pickupCollaboratorId:
  String(b.pickupCollaboratorId || "").trim() || null,
      bookingStatus: ["QUOTE_DRAFT","QUOTE_SENT","OPTION","CONFIRMED","CANCELLED","DECLINED","COMPLETED"].includes(b.bookingStatus) ? b.bookingStatus : "CONFIRMED",
      optionUntil: b.optionUntil ? new Date(`${b.optionUntil}T12:00:00`) : null,
      sceneJets: b.sceneJets || null,
      portalEnabled: Boolean(b.portalEnabled),
      guestUploadEnabled: Boolean(b.guestUploadEnabled),
      guestVideoEnabled: Boolean(b.guestVideoEnabled),
      guestUploadModerated: Boolean(b.guestUploadModerated),
      portalExpiresAt: b.portalExpiresAt ? new Date(b.portalExpiresAt + "T12:00:00") : null,
      portalPassword: String(b.portalPassword || "").trim() || null,
      fotoshareUrl: String(b.fotoshareUrl || "").trim() || null,
      frameSource: ["NONE","CLIENT","LP28"].includes(b.frameSource) ? b.frameSource : "NONE",
      frameStatus: ["NOT_REQUIRED","TO_DO","IN_PROGRESS","DONE"].includes(b.frameStatus) ? b.frameStatus : "NOT_REQUIRED",
      preparation: b.preparation || defaultPreparation(selected),
      notes: String(b.notes || "").trim() || null,
      totalPrice:
  b.totalPrice !== "" && b.totalPrice != null
    ? Number(b.totalPrice)
    : null,

deposit:
  b.deposit !== "" && b.deposit != null
    ? Number(b.deposit)
    : null,

balance:
  b.balance !== "" && b.balance != null
    ? Number(b.balance)
    : null,
    customPrintCount:
  b.customPrintCount !== "" && b.customPrintCount != null
    ? Number(b.customPrintCount)
    : null,

customPrintPrice:
  b.customPrintPrice !== "" && b.customPrintPrice != null
    ? Number(b.customPrintPrice)
    : null,
      depositPaid: Boolean(b.payments?.depositPaid),
      balancePaid: Boolean(b.payments?.balancePaid),
      cautionReceived: Boolean(b.payments?.cautionReceived),
      cautionReturned: Boolean(b.payments?.cautionReturned),
      organizerToken: crypto.randomBytes(18).toString("hex"),
      guestToken: crypto.randomBytes(12).toString("hex"),
      googleCalendarId: String(b.googleCalendarId || "").trim() || null,
      printerId: printerChoice.printer?.id || null,
      clientId,
      materials: {
        create: materials.map(m => ({ materialId: m.id }))
      }
    }
  });

  let google = { connected: false, calendar: false, drive: false };
  try {
    google = await googleService.syncEvent(req, event.id);
  } catch (err) {
    console.error("Auto-sync Google aprÃ¨s crÃ©ation :", err.message);
    google = { connected: true, calendar: false, drive: false, warnings: [err.message] };
  }

  await notifyFamilyPlanningUser({
    title:"📅 Nouvel événement ajouté",
    message:`${event.name || "Événement"} — le ${frDateShort(event.eventDate)}${event.installTime?` à ${event.installTime}`:""}.`,
    type:"INFO",
    source:"EVENT_CREATED",
    eventId:event.id
  }).catch(err=>console.error("Notification nouvel événement planning familial :",err));

  res.json({ ok: true, event, google, printerWarning: printerChoice.warning || null });
});

// Rappel caution / règlement : horodatage uniquement après confirmation explicite de l'admin.
// Conserve toutes les autres données de préparation, notamment les informations du contrat.
app.patch("/api/events/:id/client-reminder", adminOnly, async (req,res)=>{
  try{
    const action=String(req.body?.action||"");
    if(!["mark_sent","reset"].includes(action)){
      return res.status(400).json({ok:false,message:"Action de rappel invalide."});
    }
    const existing=await prisma.event.findUnique({
      where:{id:req.params.id},select:{id:true,preparation:true}
    });
    if(!existing)return res.status(404).json({ok:false,message:"Événement introuvable."});
    const prep=existing.preparation && typeof existing.preparation==="object" && !Array.isArray(existing.preparation)
      ? existing.preparation : {};
    const sentAt=action==="mark_sent" ? new Date().toISOString() : null;
    await prisma.event.update({
      where:{id:existing.id},
      data:{preparation:{...prep,clientReminderSentAt:sentAt}}
    });
    return res.json({ok:true,sentAt});
  }catch(error){
    console.error("[client-reminder]",error);
    return res.status(500).json({ok:false,message:"Impossible d'enregistrer le rappel."});
  }
});

// Quick deposit/caution status change from the events dashboard (admin only).
app.patch("/api/events/:id/caution", adminOnly, async (req,res)=>{
  try{
    const {action}=req.body||{};
    if(!["received","returned","reset_received","reset_returned"].includes(action))
      return res.status(400).json({ok:false,message:"Action de caution invalide."});
    const existing=await prisma.event.findUnique({where:{id:req.params.id},select:{id:true,cautionReceived:true,cautionReturned:true}});
    if(!existing)return res.status(404).json({ok:false,message:"Événement introuvable."});
    if(action==="returned"&&!existing.cautionReceived)return res.status(409).json({ok:false,message:"Confirmer d'abord la réception de la caution."});
    const data=action==="received"?{cautionReceived:true}:
      action==="returned"?{cautionReturned:true}:
      action==="reset_received"?{cautionReceived:false,cautionReturned:false}:{cautionReturned:false};
    const updated=await prisma.event.update({where:{id:existing.id},data,select:{cautionReceived:true,cautionReturned:true}});
    res.json({ok:true,payments:updated});
  }catch(error){console.error("[caution-quick]",error);res.status(500).json({ok:false,message:"Échec de l'enregistrement de la caution."});}
});
app.patch("/api/events/:id/payment-status", adminOnly, async (req,res)=>{
  try {
    const {paid}=req.body||{};
    if(typeof paid!=="boolean")return res.status(400).json({ok:false,message:"Statut de règlement invalide."});
    const existing=await prisma.event.findUnique({where:{id:req.params.id},select:{id:true,totalPrice:true,deposit:true,balancePaid:true}});
    if(!existing)return res.status(404).json({ok:false,message:"Événement introuvable."});
    const balance=paid?0:Math.max(0,Number(existing.totalPrice||0)-Number(existing.deposit||0));
    const updated=await prisma.event.update({where:{id:existing.id},data:{balancePaid:paid,balance},select:{balancePaid:true,balance:true}});
    res.json({ok:true,balancePaid:updated.balancePaid,balance:Number(updated.balance)});
  }catch(error){console.error("[payment-status-quick]",error);res.status(500).json({ok:false,message:"Erreur d'enregistrement du règlement."});}
});
app.put("/api/events/:id", adminOnly, async (req, res) => {
  const b = req.body || {};
  const selected = Array.isArray(b.materials) ? b.materials : [];

  const conflicts = await findMaterialConflicts({
    date: b.date,
    time: b.time,
    pickupDate: b.pickupDate,
    pickupTime: b.pickupTime,
    materialNames: selected,
    sceneJets: b.sceneJets,
    excludeEventId: req.params.id
  });

  if (conflicts.length) {
    return res.status(409).json({
      ok: false,
      error: "material_conflict",
      message: "Ressource indisponible sur cette pÃ©riode.",
      conflicts
    });
  }

  const materials = await ensureSelectedMaterials(prisma, selected);

  const currentEventForPrinter = await prisma.event.findUnique({ where:{id:req.params.id},include:{materials:{include:{material:true}}} });
  if(b.preparation?.printOverage === true && !contractService.getPrintOverageTerms(b)){
    return res.status(400).json({ok:false,message:"Le forfait évolutif nécessite une seule borne et le forfait 100 impressions."});
  }
  if(currentEventForPrinter?.contractStatus === "SIGNED" && Boolean(contractService.getPortraitIATerms(currentEventForPrinter)) !== Boolean(contractService.getPortraitIATerms(b))){
    return res.status(409).json({ok:false,message:"Annulez la signature avant de modifier l'option Portrait IA."});
  }
  if(currentEventForPrinter?.contractStatus === "SIGNED" && JSON.stringify(contractService.getPrintOverageTerms(currentEventForPrinter)) !== JSON.stringify(contractService.getPrintOverageTerms(b))){
    return res.status(409).json({ok:false,message:"Annulez la signature du contrat avant de modifier le forfait évolutif."});
  }
  const printCount = plannedPrints(selected);
  const printerChoice = b.printerId === "NONE" ? {printer:null,warning:null} : await choosePrinterForEvent({
    date:b.date,time:b.time,pickupDate:b.pickupDate,pickupTime:b.pickupTime,
    planned:printCount,excludeEventId:req.params.id,currentPrinterId:currentEventForPrinter?.printerId||null,requestedPrinterId:b.printerId||null
  });

  if(printCount > 0 && b.printerId !== "NONE" && !printerChoice.printer){
    return res.status(409).json({
      ok:false,
      error:"printer_conflict",
      message:printerChoice.warning || "Aucune imprimante disponible sur cette pÃ©riode."
    });
  }

  const event = await prisma.$transaction(async tx => {
    await tx.eventMaterial.deleteMany({ where: { eventId: req.params.id } });

    return tx.event.update({
      where: { id: req.params.id },
      data: {
        name: String(b.name || "").trim(),
        type: String(b.type || "").trim() || null,
        eventDate: new Date(`${b.date}T12:00:00`),
        installTime: String(b.time || "").trim() || null,
        pickupDate: b.pickupDate ? new Date(`${b.pickupDate}T12:00:00`) : null,
        pickupTime: String(b.pickupTime || "").trim() || null,
        address: String(b.address || "").trim() || null,
        guestCount: b.guestCount ? Number(b.guestCount) : null,
        organizerName: String(b.organizerName || "").trim() || null,
        organizerEmail: String(b.organizerEmail || "").trim() || null,
        organizerPhone: String(b.organizerPhone || "").trim() || null,
        responsibleCollaboratorId:
  String(b.responsibleCollaboratorId || "").trim() || null,

installerCollaboratorId:
  String(b.installerCollaboratorId || "").trim() || null,

pickupCollaboratorId:
  String(b.pickupCollaboratorId || "").trim() || null,
        bookingStatus: ["QUOTE_DRAFT","QUOTE_SENT","OPTION","CONFIRMED","CANCELLED","DECLINED","COMPLETED"].includes(b.bookingStatus) ? b.bookingStatus : "CONFIRMED",
        optionUntil: b.optionUntil ? new Date(`${b.optionUntil}T12:00:00`) : null,
        sceneJets: b.sceneJets || null,
        portalEnabled: Boolean(b.portalEnabled),
        guestUploadEnabled: Boolean(b.guestUploadEnabled),
        guestVideoEnabled: Boolean(b.guestVideoEnabled),
        guestUploadModerated: Boolean(b.guestUploadModerated),
        portalExpiresAt: b.portalExpiresAt ? new Date(b.portalExpiresAt + "T12:00:00") : null,
        portalPassword: String(b.portalPassword || "").trim() || null,
        fotoshareUrl: String(b.fotoshareUrl || "").trim() || null,
        frameSource: ["NONE","CLIENT","LP28"].includes(b.frameSource) ? b.frameSource : "NONE",
        frameStatus: ["NOT_REQUIRED","TO_DO","IN_PROGRESS","DONE"].includes(b.frameStatus) ? b.frameStatus : "NOT_REQUIRED",
        preparation: b.preparation || defaultPreparation(selected),
notes: String(b.notes || "").trim() || null,

totalPrice:
  b.totalPrice !== "" && b.totalPrice != null
    ? Number(b.totalPrice)
    : null,

deposit:
  b.deposit !== "" && b.deposit != null
    ? Number(b.deposit)
    : null,

balance:
  b.balance !== "" && b.balance != null
    ? Number(b.balance)
    : null,
customPrintCount:
  b.customPrintCount !== "" && b.customPrintCount != null
    ? Number(b.customPrintCount)
    : null,

customPrintPrice:
  b.customPrintPrice !== "" && b.customPrintPrice != null
    ? Number(b.customPrintPrice)
    : null,
googleCalendarId: String(b.googleCalendarId || "").trim() || null,
        printerId: printCount > 0 ? (printerChoice.printer?.id || null) : null,
        depositPaid: Boolean(b.payments?.depositPaid),
        balancePaid: Boolean(b.payments?.balancePaid),
        cautionReceived: Boolean(b.payments?.cautionReceived),
        cautionReturned: Boolean(b.payments?.cautionReturned),
        materials: {
          create: materials.map(m => ({ materialId: m.id }))
        }
      }
    });
  });

  let google = { connected: false, calendar: false, drive: false };
  try {
    google = await googleService.syncEvent(req, event.id);
  } catch (err) {
    console.error("Auto-sync Google aprÃ¨s modification :", err.message);
    google = { connected: true, calendar: false, drive: false, warnings: [err.message] };
  }

  if(
    currentEventForPrinter?.bookingStatus!=="CANCELLED" &&
    event.bookingStatus==="CANCELLED"
  ){
    await notifyFamilyPlanningUser({
      title:"❌ Événement annulé",
      message:`${event.name || "Événement"} — prévu le ${frDateShort(event.eventDate)} a été annulé.`,
      type:"WARNING",
      source:"EVENT_CANCELLED",
      eventId:event.id
    }).catch(err=>console.error("Notification événement annulé planning familial :",err));
  }

  res.json({ ok: true, event, google, printerWarning: printerChoice.warning || null });
});


app.post(
  "/api/events/:id/contract-signature/cancel",
  adminOnly,
  async (req,res)=>{
    try{
      const event=
        await prisma.event.findUnique({
          where:{id:req.params.id}
        });

      if(!event){
        return res.status(404).json({
          ok:false,
          message:"Événement introuvable."
        });
      }

      if(event.contractStatus!=="SIGNED"){
        return res.status(400).json({
          ok:false,
          message:"Ce contrat n'est pas signé."
        });
      }

      const cancelledAt=new Date();

      const historyKey=
        `contractSignatureHistory:${event.id}`;

      let history=[];

      try{
        const current=
          await prisma.appSetting.findUnique({
            where:{key:historyKey}
          });

        if(current?.value){
          const parsed=JSON.parse(current.value);

          if(Array.isArray(parsed)){
            history=parsed;
          }
        }
      }catch(parseErr){
        console.warn(
          "Lecture historique annulation signature :",
          parseErr.message
        );
      }

      history.push({
        signedAt:
          event.contractSignedAt
            ? event.contractSignedAt.toISOString()
            : null,
        signerName:
          event.contractSignerName || null,
        signerEmail:
          event.contractSignerEmail || null,
        cancelledAt:
          cancelledAt.toISOString()
      });

      history=history.slice(-20);

      await prisma.$transaction([
        prisma.appSetting.upsert({
          where:{key:historyKey},
          update:{value:JSON.stringify(history)},
          create:{
            key:historyKey,
            value:JSON.stringify(history)
          }
        }),

        prisma.event.update({
          where:{id:event.id},
          data:{
            contractStatus:"SENT",
            contractSignedAt:null,
            contractSignerName:null,
            contractSignerEmail:null,
            contractSignatureData:null
          }
        })
      ]);

      res.json({
        ok:true,
        status:"SENT",
        cancelledAt,
        signatureUrl:
          event.contractToken
            ? `${appBaseUrl(req)}/signature/${event.contractToken}`
            : null
      });

    }catch(err){
      console.error("Annulation signature contrat :",err);

      res.status(500).json({
        ok:false,
        message:"Impossible d'annuler la signature."
      });
    }
  }
);


function lp28DocumentLinksFromPrep(prep){
  let p=prep; if(typeof p==="string"){try{p=JSON.parse(p)}catch{p={}}}
  return Array.isArray(p?.documentLinks)?p.documentLinks:[];
}
function lp28DocumentLinkView(link){
  const id=String(link.id||"");
  return {id:"web-"+id,source:"WEB",name:link.displayName||documentTypeLabel(link.type),displayName:link.displayName||documentTypeLabel(link.type),type:link.type||"OTHER",typeLabel:documentTypeLabel(link.type||"OTHER"),visibleClient:link.visibleClient!==false,paymentStatus:String(link.paymentStatus||"NONE"),url:link.url,webViewLink:link.url,mimeType:"text/uri-list",createdTime:link.createdAt||null};
}
async function lp28ReadDocumentLinks(eventId){
  const e=await prisma.event.findUnique({where:{id:eventId},select:{preparation:true}});
  return lp28DocumentLinksFromPrep(e?.preparation);
}
async function lp28WriteDocumentLinks(eventId,links){
  const e=await prisma.event.findUnique({where:{id:eventId},select:{preparation:true}});
  let p=e?.preparation; if(typeof p==="string"){try{p=JSON.parse(p)}catch{p={}}} if(!p||typeof p!=="object"||Array.isArray(p))p={};
  p.documentLinks=links; await prisma.event.update({where:{id:eventId},data:{preparation:p}});
}
async function lp28WebDocuments(eventId){return (await lp28ReadDocumentLinks(eventId)).map(lp28DocumentLinkView);}

app.get("/api/events/:id/documents", adminOnly, async (req,res)=>{
  try{
    const event=await prisma.event.findUnique({
      where:{id:req.params.id},
      select:{id:true,name:true}
    });

    if(!event){
      return res.status(404).json({
        ok:false,
        message:"Événement introuvable."
      });
    }

    const result=
      await googleService.listEventDocuments(
        req,
        event.id
      );

    const documents=(result.documents||[])
      .filter(f=>
        f.mimeType==="application/pdf" ||
        /\.pdf$/i.test(f.name||"")
      )
      .map(normalizeDriveDocument).concat(await lp28WebDocuments(event.id))
      .map(d=>({
        ...d,
        adminUrl: d.source==="WEB" ? d.url :
          `/api/events/${encodeURIComponent(event.id)}` +
          `/documents/${encodeURIComponent(d.id)}/file`
      }));

    res.json({
      ok:true,
      connected:result.connected,
      event,
      documents
    });

  }catch(err){
    console.error("Liste documents événement :",err);

    res.status(500).json({
      ok:false,
      message:err.message || "Impossible de charger les documents."
    });
  }
});

app.post(
  "/api/events/:id/documents",
  adminOnly,
  documentUpload.single("file"),
  async (req,res)=>{
    try{
      if(!req.file){
        return res.status(400).json({
          ok:false,
          message:"Sélectionne un fichier PDF."
        });
      }

      const allowedTypes=[
        "QUOTE",
        "DEPOSIT_INVOICE",
        "INVOICE",
        "PURCHASE_ORDER",
        "OTHER"
      ];

      const type=
        allowedTypes.includes(String(req.body?.type||""))
          ? String(req.body.type)
          : "OTHER";

      const displayName=
        String(req.body?.displayName||"")
          .trim() ||
        documentTypeLabel(type);

      const visibleClient=
        String(req.body?.visibleClient||"true")==="true";

      const uploaded=
        await googleService.uploadEventDocument(
          req,
          req.params.id,
          req.file,
          {
            type,
            displayName,
            visibleClient
          }
        );

      const document=normalizeDriveDocument(uploaded);

      res.json({
        ok:true,
        document:{
          ...document,
          adminUrl:
            `/api/events/${encodeURIComponent(req.params.id)}` +
            `/documents/${encodeURIComponent(document.id)}/file`
        }
      });

    }catch(err){
      console.error("Ajout document événement :",err);

      res.status(500).json({
        ok:false,
        message:err.message || "Impossible d'ajouter le document."
      });
    }
  }
);

app.post("/api/events/:id/documents/link",adminOnly,async(req,res)=>{
  try{
    const raw=String(req.body?.url||"").trim(); let u; try{u=new URL(raw)}catch{return res.status(400).json({ok:false,message:"Lien web invalide."})}
    if(!["http:","https:"].includes(u.protocol))return res.status(400).json({ok:false,message:"Seuls les liens http/https sont autorisés."});
    const allowed=["QUOTE","DEPOSIT_INVOICE","INVOICE","PURCHASE_ORDER","OTHER"]; const type=allowed.includes(String(req.body?.type||""))?String(req.body.type):"OTHER";
    const links=await lp28ReadDocumentLinks(req.params.id); const item={id:crypto.randomUUID(),url:u.toString(),type,displayName:String(req.body?.displayName||"").trim()||documentTypeLabel(type),visibleClient:req.body?.visibleClient!==false,paymentStatus:["NONE","UPCOMING","PAID","PARTIAL","OVERDUE"].includes(String(req.body?.paymentStatus||""))?String(req.body.paymentStatus):"NONE",createdAt:new Date().toISOString()};
    links.unshift(item); await lp28WriteDocumentLinks(req.params.id,links.slice(0,100)); res.json({ok:true,document:lp28DocumentLinkView(item)});
  }catch(err){console.error("Document link create",err);res.status(500).json({ok:false,message:"Impossible d'ajouter le lien web."});}
});

app.patch(
  "/api/events/:id/documents/:fileId",
  adminOnly,
  async (req,res)=>{
    try{
      if(String(req.params.fileId||"").startsWith("web-")){
        const id=String(req.params.fileId).slice(4),links=await lp28ReadDocumentLinks(req.params.id),i=links.findIndex(x=>String(x.id)===id);
        if(i<0)return res.status(404).json({ok:false,message:"Lien introuvable."});
        if(req.body?.type)links[i].type=String(req.body.type); if(req.body?.displayName!=null)links[i].displayName=String(req.body.displayName).trim()||documentTypeLabel(links[i].type); if(req.body?.visibleClient!=null)links[i].visibleClient=Boolean(req.body.visibleClient); if(req.body?.paymentStatus!=null && ["NONE","UPCOMING","PAID","PARTIAL","OVERDUE"].includes(String(req.body.paymentStatus)))links[i].paymentStatus=String(req.body.paymentStatus);
        await lp28WriteDocumentLinks(req.params.id,links); return res.json({ok:true,document:lp28DocumentLinkView(links[i])});
      }

      const updated=
        await googleService.updateEventDocumentMetadata(
          req,
          req.params.id,
          req.params.fileId,
          {
            type:req.body?.type,
            displayName:req.body?.displayName,
            visibleClient:Boolean(req.body?.visibleClient)
          }
        );

      res.json({
        ok:true,
        document:normalizeDriveDocument(updated)
      });

    }catch(err){
      console.error("Modification document événement :",err);

      res.status(500).json({
        ok:false,
        message:err.message || "Impossible de modifier le document."
      });
    }
  }
);

app.delete(
  "/api/events/:id/documents/:fileId",
  adminOnly,
  async (req,res)=>{
    try{
      if(String(req.params.fileId||"").startsWith("web-")){
        const id=String(req.params.fileId).slice(4);
        const links=await lp28ReadDocumentLinks(req.params.id);
        const remaining=links.filter(item=>String(item.id)!==id);
        if(remaining.length===links.length)return res.status(404).json({ok:false,message:"Lien introuvable."});
        await lp28WriteDocumentLinks(req.params.id,remaining);
        return res.json({ok:true});
      }
      await googleService.deleteEventDocument(
        req,
        req.params.id,
        req.params.fileId
      );

      res.json({ok:true});

    }catch(err){
      console.error("Suppression document événement :",err);

      res.status(500).json({
        ok:false,
        message:err.message || "Impossible de supprimer le document."
      });
    }
  }
);

app.get(
  "/api/events/:id/documents/:fileId/file",
  adminOnly,
  async (req,res)=>{
    try{
      if(String(req.params.fileId||"").startsWith("web-")){
        const links=await lp28ReadDocumentLinks(req.params.id);
        const entry=links.find(x=>String(x.id)===String(req.params.fileId).slice(4));
        if(!entry)return res.status(404).end();
        let target;try{target=new URL(String(entry.url||""))}catch{return res.status(400).end()}
        if(!["http:","https:"].includes(target.protocol))return res.status(400).end();
        return res.redirect(302,target.toString());
      }
      const driveResult=
        await googleService.listEventDocuments(
          req,
          req.params.id
        );

      const document=
        (driveResult.documents||[])
          .find(f=>f.id===req.params.fileId);

      if(!document){
        return res.status(404).end();
      }

      const stream=
        await googleService.getMemoryFromDrive(
          req,
          document.id
        );

      res.setHeader(
        "Content-Type",
        document.mimeType || "application/pdf"
      );

      res.setHeader(
        "Content-Disposition",
        `inline; filename="${String(document.name||"document.pdf")
          .replace(/"/g,"")}"`
      );

      stream.on("error",err=>{
        console.error("Lecture document admin :",err);

        if(!res.headersSent){
          res.status(500).end();
        }
      });

      stream.pipe(res);

    }catch(err){
      console.error("Ouverture document admin :",err);

      if(!res.headersSent){
        res.status(500).end();
      }
    }
  }
);

app.post("/api/events/:id/archive", adminOnly, async (req, res) => {
  const current = await prisma.event.findUnique({ where: { id: req.params.id } });
  if (!current) return res.status(404).json({ ok: false, message: "Ã‰vÃ©nement introuvable." });

  const event = await prisma.event.update({
    where: { id: current.id },
    data: { archived: !current.archived }
  });

  res.json({ ok: true, event });
});

app.delete("/api/events/:id", adminOnly, async (req, res) => {
  const event = await prisma.event.findUnique({ where: { id: req.params.id } });
  if (!event) return res.status(404).json({ ok: false, message: "Ã‰vÃ©nement introuvable." });

  await googleService.deleteCalendarEvent(req, event);
  await prisma.event.delete({ where: { id: req.params.id } });

  await notifyFamilyPlanningUser({
    title:"🗑️ Événement supprimé",
    message:`${event.name || "Événement"} — prévu le ${frDateShort(event.eventDate)} a été supprimé du planning.`,
    type:"WARNING",
    source:"EVENT_DELETED"
  }).catch(err=>console.error("Notification événement supprimé planning familial :",err));

  // Le dossier Drive est volontairement conservÃ© pour Ã©viter toute perte de photos/documents.
  res.json({ ok: true });
});

app.get("/api/events/:id/share", adminOnly, async (req, res) => {
  let event = await prisma.event.findUnique({ where: { id: req.params.id } });

  if (!event) {
    return res.status(404).json({
      ok: false,
      message: "Événement introuvable."
    });
  }

  // Dès qu'un lien de partage est demandé depuis l'administration,
  // le portail est activé automatiquement afin d'éviter un lien 404.
  if (!event.portalEnabled || !event.guestUploadEnabled) {
    event = await prisma.event.update({
      where: { id: event.id },
      data: {
        portalEnabled: true,
        guestUploadEnabled: true
      }
    });
  }

  const base = appBaseUrl(req);

  const guestUrl = `${base}/portal/${event.guestToken}`;
  const organizerUrl = `${base}/portal/${event.organizerToken}`;

  const qrDataUrl = await QRCode.toDataURL(
    guestUrl,
    { width: 700, margin: 2 }
  );

  res.json({
    ok: true,
    guestUrl,
    organizerUrl,
    qrDataUrl,
    portalEnabled: true
  });
});


app.get("/api/material-planning", moduleViewOnly("materialPlanning"), async (req, res) => {
  const start = req.query.start ? new Date(`${req.query.start}T00:00:00`) : new Date();
  const days = Math.min(Math.max(Number(req.query.days || 7), 1), 31);
  const end = new Date(start);
  end.setDate(end.getDate() + days);

  const events = await prisma.event.findMany({
    where: {
      archived: false,
      eventDate: { lt: end }
    },
    include: {
      printer: true,
      materials: { include: { material: true } }
    },
    orderBy: { eventDate: "asc" }
  });

  const materials = await prisma.material.findMany({
    where: { active: true },
    orderBy: [{ category: "asc" }, { name: "asc" }]
  });
const unavailabilities = await prisma.materialUnavailability.findMany({
  where: {
    status: "ACTIVE",
    startAt: { lt: end },
    endAt: { gte: start }
  },
  include: {
    material: true
  },
  orderBy: {
    startAt: "asc"
  }
});
  const relevantEvents = events.filter(event => {
    const range = eventRangeFromRecord(event);
    return range.end >= start && range.start < end;
  });

  res.json({
    ok: true,
    start: start.toISOString().slice(0,10),
    days,
    materials,
    unavailabilities,
    events: relevantEvents.map(event => ({
      id: event.id,
      name: event.name,
      type: event.type,
      date: event.eventDate.toISOString().slice(0,10),
      time: event.installTime,
      pickupDate: event.pickupDate?.toISOString().slice(0,10) || event.eventDate.toISOString().slice(0,10),
      pickupTime: event.pickupTime,
      address: event.address,
      materials: event.materials.map(x => x.material.name)
    }))
  });
});

app.get("/api/availability", anyModuleViewOnly(["planning","materialPlanning"]), async (req, res) => {
  const date = String(req.query.date || "");
  const time = String(req.query.time || "00:00");
  const pickupDate = String(req.query.pickupDate || date);
  const pickupTime = String(req.query.pickupTime || "23:59");

  if (!date) return res.status(400).json({ ok: false, message: "Date obligatoire." });

  const materials = await prisma.material.findMany({
    where: { active: true },
    orderBy: [{ category: "asc" }, { name: "asc" }]
  });

  const result = [];
  for (const material of materials) {
    const conflicts = await findMaterialConflicts({
      date, time, pickupDate, pickupTime,
      materialNames: [material.name]
    });

    result.push({
      id: material.id,
      name: material.name,
      category: material.category,
      available: conflicts.length === 0,
      conflicts
    });
  }

  res.json({ ok: true, items: result });
});

app.put("/api/events/:id/preparation", adminOnly, async (req, res) => {
  const preparation = {...(req.body?.preparation || {})};
  const existing = await prisma.event.findUnique({where:{id:req.params.id},select:{preparation:true}});
  // L'option contractuelle se modifie uniquement depuis le formulaire complet.
  if(existing?.preparation?.printOverage === true) preparation.printOverage = true;
  else delete preparation.printOverage;
  if(existing?.preparation?.portraitIAContract === true) preparation.portraitIAContract = true;
  else delete preparation.portraitIAContract;
  const event = await prisma.event.update({
    where: { id: req.params.id },
    data: { preparation }
  });
  res.json({ ok: true, preparation: event.preparation });
});


app.get("/api/planning-24-months", adminOnly, async (req, res) => {
  const startDate = req.query.start
    ? new Date(`${req.query.start}-01T00:00:00`)
    : new Date(new Date().getFullYear(), new Date().getMonth(), 1);

  const endDate = new Date(startDate);
  endDate.setMonth(endDate.getMonth() + 24);

  const events = await prisma.event.findMany({
    where: {
      archived: false,
      bookingStatus: { in: ["OPTION", "CONFIRMED"] },
      eventDate: { gte: startDate, lt: endDate }
    },
    include: {
      materials: { include: { material: true } }
    },
    orderBy: { eventDate: "asc" }
  });

  const months = [];
  for (let i = 0; i < 24; i++) {
    const d = new Date(startDate);
    d.setMonth(d.getMonth() + i);
    const key = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`;
    const monthEvents = events.filter(e => e.eventDate.toISOString().slice(0,7) === key);

    months.push({
      key,
      year: d.getFullYear(),
      month: d.getMonth() + 1,
      total: monthEvents.length,
      confirmed: monthEvents.filter(e => e.bookingStatus === "CONFIRMED").length,
      options: monthEvents.filter(e => e.bookingStatus === "OPTION").length,
      materials: monthEvents.flatMap(e => e.materials.map(x => x.material.name))
    });
  }

  res.json({ ok: true, months });
});


// ---------------- V8 ADMIN ONLY : inventaire / imprimantes / papier ----------------
app.get("/api/admin/inventory", adminOnly, async (req,res)=>{
  const [materials,printers]=await Promise.all([
    prisma.material.findMany({where:{active:true},orderBy:[{category:"asc"},{name:"asc"}]}),
    prisma.printer.findMany({where:{active:true},orderBy:{name:"asc"}})
  ]);
  res.json({ok:true,materials,printers});
});

app.post("/api/admin/printers/:id/reload", adminOnly, async (req,res)=>{
  const capacity=Math.max(Number(req.body?.capacity||0),0);
  if(!capacity) return res.status(400).json({ok:false,message:"CapacitÃ© obligatoire."});

  const printer=await prisma.printer.update({
    where:{id:req.params.id},
    data:{
      loadedCapacity:capacity,
      remainingPrints:capacity,
      lastReloadAt:new Date()
    }
  });

  await prisma.printerPaperMovement.create({
    data:{
      printerId:printer.id,
      quantity:capacity,
      movementType:"RELOAD",
      note:"Nouveau consommable installÃ©"
    }
  });

  res.json({ok:true,printer});
});

app.post("/api/admin/printers/:id/use", adminOnly, async (req,res)=>{
  const used=Math.max(Number(req.body?.used||0),0);
  if(!used) return res.status(400).json({ok:false,message:"Nombre d'impressions obligatoire."});

  const current=await prisma.printer.findUnique({where:{id:req.params.id}});
  if(!current) return res.status(404).json({ok:false,message:"Imprimante introuvable."});

  const remaining=Math.max(current.remainingPrints-used,0);
  const printer=await prisma.printer.update({
    where:{id:current.id},
    data:{
      remainingPrints:remaining,
      totalPrints:{increment:used}
    }
  });

  await prisma.printerPaperMovement.create({
    data:{
      printerId:current.id,
      eventId:req.body?.eventId||null,
      quantity:-used,
      movementType:"USE",
      note:req.body?.note||null
    }
  });

  res.json({ok:true,printer});
});

app.get("/api/admin/printers/:id/history", adminOnly, async (req,res)=>{
  const movements=await prisma.printerPaperMovement.findMany({
    where:{printerId:req.params.id},
    orderBy:{createdAt:"desc"},
    take:100
  });
  res.json({ok:true,movements});
});

// ---------------- V8.2 ADMIN : Assistance & Pilotage ----------------
app.get("/api/admin/assistance", adminOnly, async (req,res)=>{
  await ensureV82Settings();
  const [videos,settingsRows]=await Promise.all([
    prisma.assistanceVideo.findMany({where:{active:true},orderBy:[{sortOrder:"asc"},{createdAt:"asc"}]}),
    prisma.appSetting.findMany()
  ]);
  res.json({ok:true,videos,settings:Object.fromEntries(settingsRows.map(x=>[x.key,x.value]))});
});

app.post("/api/admin/assistance/videos", adminOnly, async (req,res)=>{
  const title=String(req.body?.title||"").trim();
  const url=String(req.body?.url||"").trim();
  if(!title||!url)return res.status(400).json({ok:false,message:"Titre et lien obligatoires."});
  const video=await prisma.assistanceVideo.create({data:{title,url,sortOrder:Number(req.body?.sortOrder||0)}});
  res.json({ok:true,video});
});

app.delete("/api/admin/assistance/videos/:id", adminOnly, async (req,res)=>{
  await prisma.assistanceVideo.delete({where:{id:req.params.id}});
  res.json({ok:true});
});

app.post("/api/admin/assistance/settings", adminOnly, async (req,res)=>{
  for(const key of Object.keys(DEFAULT_ASSISTANCE_SETTINGS)){
    if(typeof req.body?.[key]==="string"){
      await prisma.appSetting.upsert({
        where:{key},
        update:{value:req.body[key].trim()},
        create:{key,value:req.body[key].trim()}
      });
    }
  }
  res.json({ok:true});
});

function portalAccessMode(event){
  const raw=event?.preparation && typeof event.preparation==="object"
    ? event.preparation.portalAccessMode
    : null;
  return ["OPEN","GUEST_LOCKED","ALL_LOCKED"].includes(raw) ? raw : "OPEN";
}

function portalMaintenanceMessage(){
  return "Suite à une maintenance temporaire, l’accès à cette galerie est momentanément verrouillé. Merci de réessayer ultérieurement.";
}

function isPortalAccessLocked(access){
  if(!access?.event)return false;
  const mode=portalAccessMode(access.event);
  return mode==="ALL_LOCKED" || (mode==="GUEST_LOCKED" && access.role==="GUEST");
}

async function portalAccessRaw(token){
  const event=await prisma.event.findFirst({where:{OR:[{guestToken:token},{organizerToken:token}]}});
  if(!event)return null;
  return {event,role:event.organizerToken===token?"ORGANIZER":"GUEST"};
}

async function portalAccess(token){
  const access=await portalAccessRaw(token);
  if(!access || isPortalAccessLocked(access))return null;
  return access;
}

function originalsSettingKey(eventId){
  return `galleryShowOriginalsToGuests:${eventId}`;
}

async function getShowOriginalsToGuests(eventId){
  const row=await prisma.appSetting.findUnique({
    where:{key:originalsSettingKey(eventId)}
  });
  return String(row?.value||"false").toLowerCase()==="true";
}
function safeMedia(m,token){
  return {
    id:m.id,
    url:`/api/guest/${encodeURIComponent(token)}/memories/${m.id}/file`,
    thumbnailUrl:m.mediaType==="PHOTO"?`/api/guest/${encodeURIComponent(token)}/memories/${m.id}/thumbnail`:null,
    originalName:m.originalName,
    mimeType:m.mimeType,
    mediaType:m.mediaType,
    status:m.status,
    uploadedBy:m.uploadedBy,
    sourceGroup:
      m.uploadedBy==="LUMABOOTH_ORIGINAL"
        ? "ORIGINAL"
        : m.uploadedBy==="LUMABOOTH_ANIMATED"
          ? "ANIMATED"
          : "PRINT_GUEST",
    createdAt:m.createdAt
  };
}

// Endpoint public limitÃ© au portail organisateur/invitÃ©.
// Aucun lien d'administration, inventaire ou stock n'est exposÃ© ici.
 
function documentTypeLabel(type){
  return ({
    QUOTE:"Devis",
    DEPOSIT_INVOICE:"Facture d'acompte",
    INVOICE:"Facture",
    PURCHASE_ORDER:"Bon de commande",
    OTHER:"Autre document"
  })[type] || "Document";
}

function normalizeDriveDocument(file){
  const props=file?.appProperties||{};
  const explicitType=String(props.lp28Type||"").trim();

  let type=explicitType;

  if(!type){
    const name=String(file?.name||"");

    if(/devis|quote/i.test(name)){
      type="QUOTE";
    }else if(/acompte/i.test(name) && /facture|invoice/i.test(name)){
      type="DEPOSIT_INVOICE";
    }else if(/facture|invoice/i.test(name)){
      type="INVOICE";
    }else if(/bon[ _-]*de[ _-]*commande|purchase[ _-]*order/i.test(name)){
      type="PURCHASE_ORDER";
    }else{
      type="OTHER";
    }
  }

  const legacyVisible =
    /facture|invoice|devis|quote|bon[ _-]*de[ _-]*commande|purchase[ _-]*order/i
      .test(String(file?.name||""));

  const visibleClient =
    props.lp28VisibleClient != null
      ? String(props.lp28VisibleClient)==="true"
      : legacyVisible;

  const displayName=
    String(
      props.lp28DisplayName ||
      file?.name ||
      documentTypeLabel(type)
    ).replace(/\.pdf$/i,"");

  return {
    id:file.id,
    name:file.name,
    displayName,
    type,
    typeLabel:documentTypeLabel(type),
    visibleClient,
    mimeType:file.mimeType,
    createdTime:file.createdTime||null,
    modifiedTime:file.modifiedTime||null,
    webViewLink:file.webViewLink||null
  };
}


const mathisSavPhotoUpload=multer({
  storage:memoriesStorage,
  limits:{fileSize:12*1024*1024,files:1},
  fileFilter:(req,file,cb)=>{
    const ok=["image/jpeg","image/png","image/webp","image/heic","image/heif"].includes(file.mimetype);
    cb(ok?null:new Error("Format photo SAV non autorisé."),ok);
  }
});

// === Mathis SAV V3 — incidents persistants et synchronisés ===
app.post("/api/guest/:token/mathis/incidents", async (req,res)=>{
  try{
    const access=await portalAccess(req.params.token);
    if(!access?.event || !access.event.portalEnabled)return res.status(404).json({ok:false,message:"Portail indisponible."});
    const firstName=String(req.body?.contactFirstName||"").trim();
    const phone=String(req.body?.contactPhone||"").trim();
    if(!firstName || !phone)return res.status(400).json({ok:false,message:"Prénom et téléphone obligatoires."});
    const incident=await prisma.mathisIncident.create({data:{
      eventId:access.event.id,portalRole:access.role,
      booth:String(req.body?.booth||"").slice(0,120),printer:String(req.body?.printer||"").slice(0,120),
      issue:String(req.body?.issue||"").slice(0,160),diagnostic:String(req.body?.diagnostic||"").slice(0,500),
      led:String(req.body?.led||"").slice(0,180),contactFirstName:firstName.slice(0,80),contactPhone:phone.slice(0,40),
      photosAvailable:req.body?.photosAvailable!==false,printsAvailable:req.body?.printsAvailable===true,status:"REQUESTED"
    }});
    await addNotification({title:"🚨 Mathis — demande N2",message:`${access.event.name} · ${firstName} · ${phone} · ${incident.issue||"Assistance"}`,type:"URGENT",source:"MATHIS",audience:"ADMIN",eventId:access.event.id}).catch(()=>{});
    res.json({ok:true,incident});
  }catch(err){console.error("Mathis create incident",err);res.status(500).json({ok:false,message:"Impossible de transmettre la demande."});}
});
app.post("/api/guest/:token/mathis/incidents/resolved", async (req,res)=>{
  try{
    const access=await portalAccess(req.params.token);
    if(!access?.event || !access.event.portalEnabled)return res.status(404).json({ok:false,message:"Portail indisponible."});
    const incident=await prisma.mathisIncident.create({data:{
      eventId:access.event.id,portalRole:access.role,level:1,
      booth:String(req.body?.booth||"").slice(0,120),printer:String(req.body?.printer||"").slice(0,120),
      issue:String(req.body?.issue||"").slice(0,160),diagnostic:String(req.body?.diagnostic||"Résolu par Mathis").slice(0,500),
      led:String(req.body?.led||"").slice(0,180),contactFirstName:"Mathis",contactPhone:"",
      photosAvailable:req.body?.photosAvailable!==false,printsAvailable:req.body?.printsAvailable!==false,status:"RESOLVED",resolvedAt:new Date()
    }});
    res.json({ok:true,incident});
  }catch(err){console.error("Mathis resolved N1",err);res.status(500).json({ok:false,message:"Impossible d'enregistrer le compte rendu."});}
});
app.post("/api/guest/:token/mathis/incidents/:id/photos", mathisSavPhotoUpload.single("photo"), async(req,res)=>{
  const f=req.file;
  if(!f)return res.status(400).json({ok:false,message:"Photo manquante."});
  try{
    const access=await portalAccess(req.params.token);
    if(!access?.event || !access.event.portalEnabled)return res.status(404).json({ok:false,message:"Portail indisponible."});
    const incident=await prisma.mathisIncident.findFirst({where:{id:req.params.id,eventId:access.event.id}});
    if(!incident)return res.status(404).json({ok:false,message:"Assistance introuvable."});
    if(!prisma.mathisIncidentPhoto?.create){
      return res.status(503).json({ok:false,message:"Module photos SAV en cours de mise à jour. Réessayez dans quelques instants."});
    }
    const uploaded=await googleService.uploadMathisSavPhoto(req,access.event,incident,f,String(req.body?.controlType||"controle").slice(0,100));
    const photo=await prisma.mathisIncidentPhoto.create({data:{incidentId:incident.id,eventId:access.event.id,fileName:uploaded.name||f.originalname,mimeType:f.mimetype,sizeBytes:f.size,driveFileId:uploaded.id,driveUrl:uploaded.webViewLink||uploaded.webContentLink||null,controlType:String(req.body?.controlType||"controle").slice(0,100),booth:incident.booth||null}});
    res.json({ok:true,photo});
  }catch(err){console.error("Mathis SAV photo",err);res.status(500).json({ok:false,message:"Impossible d'enregistrer la photo de contrôle SAV."});}
  finally{if(f?.path)fs.unlink(f.path,()=>{});}
});
app.get("/api/guest/:token/mathis/printer-status/:boothName", async (req,res)=>{
  try{
    const access=await portalAccess(req.params.token);
    if(!access?.event)return res.status(404).json({ok:false});
    const boothName=String(req.params.boothName||"").trim().toUpperCase();
    if(!["LOLA","NINA","GABIN"].includes(boothName))return res.status(400).json({ok:false,message:"Borne invalide."});
    const row=await prisma.appSetting.findUnique({where:{key:boothStatusKey(boothName)}}).catch(()=>null);
    let payload={};
    try{payload=row?.value&&typeof row.value==="object"?row.value:JSON.parse(String(row?.value||"{}"));}catch{payload={};}
    const p=payload?.printer||{};
    res.json({ok:true,printer:{
      present:Boolean(p.present),model:String(p.model||"").slice(0,100)||null,rawStatus:String(p.rawStatus||"").slice(0,100)||null,
      statusSeverity:String(p.statusSeverity||"").slice(0,20)||null,statusLabel:String(p.statusLabel||"").slice(0,160)||null,
      statusFresh:p.statusFresh===null||typeof p.statusFresh==="undefined"?null:Boolean(p.statusFresh),statusAgeSeconds:Number.isFinite(Number(p.statusAgeSeconds))?Math.max(0,Number(p.statusAgeSeconds)):null
    }});
  }catch(err){console.error("Mathis printer status",err);res.status(500).json({ok:false,message:"Statut imprimante indisponible."});}
});
app.get("/api/guest/:token/mathis/incidents/active", async (req,res)=>{
  try{
    const access=await portalAccess(req.params.token);
    if(!access?.event)return res.status(404).json({ok:false});
    const incident=await prisma.mathisIncident.findFirst({where:{eventId:access.event.id,status:{in:["REQUESTED","REMOTE","LEVEL3"]}},orderBy:{createdAt:"desc"}});
    res.json({ok:true,incident});
  }catch(err){res.status(500).json({ok:false});}
});
app.get("/api/guest/:token/mathis/incidents/:id", async(req,res)=>{
  try{
    const access=await portalAccess(req.params.token);
    if(!access?.event)return res.status(404).json({ok:false});
    const incident=await prisma.mathisIncident.findFirst({where:{id:req.params.id,eventId:access.event.id}});
    if(!incident)return res.status(404).json({ok:false});
    res.json({ok:true,incident});
  }catch(err){res.status(500).json({ok:false});}
});
app.get("/api/admin/mathis/incidents", adminOnly, async(req,res)=>{
  try{
    // Charger d'abord les incidents sans la nouvelle relation afin de rester compatible
    // avec une instance Render qui redémarrerait momentanément avec un client Prisma en cache.
    const incidents=await prisma.mathisIncident.findMany({
      include:{event:{select:{id:true,name:true,eventDate:true}}},
      orderBy:{createdAt:"desc"},
      take:100
    });

    const ids=incidents.map(i=>i.id);
    let photosByIncident=new Map();
    if(ids.length && prisma.mathisIncidentPhoto?.findMany){
      const photos=await prisma.mathisIncidentPhoto.findMany({
        where:{incidentId:{in:ids}},
        orderBy:{createdAt:"asc"}
      });
      for(const photo of photos){
        if(!photosByIncident.has(photo.incidentId))photosByIncident.set(photo.incidentId,[]);
        photosByIncident.get(photo.incidentId).push(photo);
      }
    }

    res.json({ok:true,incidents:incidents.map(i=>({...i,photos:photosByIncident.get(i.id)||[]}))});
  }catch(err){
    console.error("Mathis admin incidents",err);
    res.status(500).json({ok:false,message:"Impossible de charger les assistances Mathis."});
  }
});
app.patch("/api/admin/mathis/incidents/:id/read", adminOnly, async(req,res)=>{
  try{
    const incident=await prisma.mathisIncident.findUnique({where:{id:req.params.id}});
    if(!incident || incident.level!==1)return res.status(404).json({ok:false,message:"Information N1 introuvable."});
    const updated=await prisma.mathisIncident.update({where:{id:req.params.id},data:{adminReadAt:new Date()}});
    res.json({ok:true,incident:updated});
  }catch(err){console.error("Mathis N1 read",err);res.status(500).json({ok:false,message:"Impossible de marquer cette information comme lue."});}
});
app.delete("/api/admin/mathis/incidents", adminOnly, async(req,res)=>{
  try{
    const ids=Array.isArray(req.body?.ids)?req.body.ids.map(String).filter(Boolean).slice(0,100):[];
    if(!ids.length)return res.status(400).json({ok:false,message:"Aucune assistance sélectionnée."});
    const incidents=await prisma.mathisIncident.findMany({where:{id:{in:ids},status:{in:["RESOLVED","CLOSED"]}},select:{id:true}});
    const allowedIds=incidents.map(i=>i.id);
    if(!allowedIds.length)return res.json({ok:true,deleted:0,deletedPhotos:0});
    const photos=await prisma.mathisIncidentPhoto.findMany({where:{incidentId:{in:allowedIds}},select:{id:true,driveFileId:true}});
    const failures=[];
    for(const photo of photos){
      if(!photo.driveFileId)continue;
      try{await googleService.deleteMemoryFromDrive(req,photo.driveFileId)}
      catch(err){failures.push(photo.id);console.error("Suppression photo SAV Drive",photo.id,err?.message||err)}
    }
    if(failures.length)return res.status(502).json({ok:false,message:`${failures.length} photo(s) SAV n'ont pas pu être supprimée(s) de Google Drive. L'assistance est conservée pour permettre de réessayer.`});
    const result=await prisma.mathisIncident.deleteMany({where:{id:{in:allowedIds}}});
    res.json({ok:true,deleted:result.count,deletedPhotos:photos.length});
  }catch(err){console.error("Mathis bulk delete",err);res.status(500).json({ok:false,message:"Suppression impossible."});}
});
async function getMathisLatestPhoto(req,incident){
  let media=await prisma.memoryMedia.findFirst({where:{eventId:incident.eventId,deletedAt:null,mediaType:"PHOTO",uploadedBy:"LUMABOOTH_ORIGINAL"},orderBy:{createdAt:"desc"}});
  if(!media)media=await prisma.memoryMedia.findFirst({where:{eventId:incident.eventId,deletedAt:null,mediaType:"PHOTO"},orderBy:{createdAt:"desc"}});
  if(media)return {source:"GALERIE",photoName:media.originalName||media.fileName,photoTime:media.createdAt,mimeType:media.mimeType||"image/jpeg",media};
  const sav=await prisma.mathisIncidentPhoto.findFirst({where:{incidentId:incident.id},orderBy:{createdAt:"desc"}});
  if(sav)return {source:"SAV",photoName:sav.fileName,photoTime:sav.createdAt,mimeType:sav.mimeType||"image/jpeg",sav};
  return null;
}
app.get("/api/admin/mathis/incidents/:id/latest-photo", adminOnly, async(req,res)=>{
  try{
    const incident=await prisma.mathisIncident.findUnique({where:{id:req.params.id}});
    if(!incident)return res.status(404).json({ok:false,message:"Assistance introuvable."});
    const photo=await getMathisLatestPhoto(req,incident);
    if(!photo)return res.status(404).json({ok:false,message:"Aucune photo exploitable trouvée pour cet événement."});
    const base=`/api/admin/mathis/incidents/${encodeURIComponent(incident.id)}/latest-photo/file`;
    res.json({ok:true,photo:{source:photo.source,photoName:photo.photoName,photoTime:photo.photoTime,viewUrl:base,downloadUrl:`${base}?download=1`}});
  }catch(err){console.error("Mathis latest photo",err);res.status(500).json({ok:false,message:"Impossible de récupérer la dernière photo."})}
});
app.get("/api/admin/mathis/incidents/:id/latest-photo/file", adminOnly, async(req,res)=>{
  try{
    const incident=await prisma.mathisIncident.findUnique({where:{id:req.params.id}});
    if(!incident)return res.status(404).end();
    const photo=await getMathisLatestPhoto(req,incident);
    if(!photo)return res.status(404).end();
    const safeName=String(photo.photoName||"photo.jpg").replace(/["\\\r\n]/g,"");
    res.setHeader("Content-Type",photo.mimeType||"image/jpeg");
    res.setHeader("Cache-Control","private, max-age=60");
    res.setHeader("Content-Disposition",`${req.query.download==="1"?"attachment":"inline"}; filename="${safeName}"`);
    if(photo.media){
      if(photo.media.storageType==="DRIVE"&&photo.media.driveFileId){const stream=await googleService.getMemoryFromDrive(req,photo.media.driveFileId);stream.on("error",()=>{if(!res.headersSent)res.status(500).end()});return stream.pipe(res)}
      const localPath=photo.media.storagePath||path.join(MEMORIES_DIR,photo.media.fileName);if(localPath&&fs.existsSync(localPath))return res.sendFile(localPath);
    }
    if(photo.sav?.driveFileId){const stream=await googleService.getMemoryFromDrive(req,photo.sav.driveFileId);stream.on("error",()=>{if(!res.headersSent)res.status(500).end()});return stream.pipe(res)}
    return res.status(404).end();
  }catch(err){console.error("Mathis latest photo file",err);if(!res.headersSent)res.status(500).end()}
});

app.patch("/api/admin/mathis/incidents/:id/status", adminOnly, async(req,res)=>{
  const allowed=["REMOTE","LEVEL3","RESOLVED","CLOSED"];
  const status=String(req.body?.status||"").toUpperCase();
  if(!allowed.includes(status))return res.status(400).json({ok:false,message:"Statut invalide."});
  const now=new Date();
  const data={status,adminNote:req.body?.adminNote==null?undefined:String(req.body.adminNote).slice(0,1000)};
  if(status==="REMOTE")data.takenAt=now;
  if(status==="LEVEL3")data.level3At=now;
  if(status==="RESOLVED"||status==="CLOSED")data.resolvedAt=now;
  const incident=await prisma.mathisIncident.update({where:{id:req.params.id},data});
  res.json({ok:true,incident});
});
// Rappel SAV unique après 5 minutes si le N2 n'a pas encore été pris en charge.
setInterval(async()=>{
 try{
  const cutoff=new Date(Date.now()-5*60*1000);
  const pending=await prisma.mathisIncident.findMany({where:{status:"REQUESTED",createdAt:{lte:cutoff},reminder5SentAt:null},include:{event:{select:{name:true}}},take:20});
  for(const incident of pending){
   const claimed=await prisma.mathisIncident.updateMany({where:{id:incident.id,status:"REQUESTED",reminder5SentAt:null},data:{reminder5SentAt:new Date()}});
   if(!claimed.count)continue;
   await addNotification({title:"🚨 Rappel Mathis — N2 en attente",message:`${incident.event?.name||"Événement"} · ${incident.booth||"Borne"} · ${incident.issue||"Assistance"} — demande non prise en charge depuis 5 min`,type:"URGENT",source:"MATHIS",audience:"ADMIN",eventId:incident.eventId}).catch(()=>{});
  }
 }catch(err){console.error("Rappel Mathis N2 :",err.message);}
},60*1000);

// === fin Mathis SAV V3 ===

app.get("/api/guest/:token/portal", async (req,res)=>{
  try{
    await ensureV82Settings();

    const access=await portalAccessRaw(req.params.token);
    const event=access?.event;

    if(!event || !event.portalEnabled){
      return res.status(404).json({
        ok:false,
        message:"Portail indisponible."
      });
    }

    if(isPortalAccessLocked(access)){
      return res.status(423).json({
        ok:false,
        code:"PORTAL_TEMPORARILY_LOCKED",
        message:portalMaintenanceMessage()
      });
    }

    if(
      event.portalExpiresAt &&
      event.portalExpiresAt < new Date()
    ){
      return res.status(410).json({
        ok:false,
        message:"Portail expiré."
      });
    }

    const [videos,settingsRows]=await Promise.all([
      prisma.assistanceVideo.findMany({
        where:{active:true},
        orderBy:[
          {sortOrder:"asc"},
          {createdAt:"asc"}
        ]
      }),

      prisma.appSetting.findMany({
        where:{
          key:{
            in:[
              "supportPhone",
              "whatsappUrl",
              "googleReviewUrl"
            ]
          }
        }
      })
    ]);

    const safeSettings=
      Object.fromEntries(
        settingsRows.map(x=>[x.key,x.value])
      );

    let organizerDocuments=null;
    let guestShare=null;
    let prep=event.preparation;
    if(typeof prep==="string"){try{prep=JSON.parse(prep)}catch{prep={}}}
    const savedPortal=prep?.portalPermissions&&typeof prep.portalPermissions==="object"?prep.portalPermissions:{};
    const organizerGuestAccess=prep?.organizerGuestAccess&&typeof prep.organizerGuestAccess==="object"?prep.organizerGuestAccess:{};
    /* LP28_PERSONALIZATION_GALLERY_COMPAT_V1 */
    const portalPermissions={organizerContract:savedPortal.organizerContract!==false,organizerDocuments:savedPortal.organizerDocuments!==false,organizerShare:savedPortal.organizerShare!==false,organizerMathis:savedPortal.organizerMathis!==false,guestGallery:savedPortal.guestGallery!==false,guestMathis:savedPortal.guestMathis!==false,guestPhotoboothOpen:organizerGuestAccess.photoboothOpen!==false,guestQrGalleryOpen:organizerGuestAccess.qrGalleryOpen!==false,personalizationAccess:savedPortal.personalizationAccess===true,personalizationTemplatesBooth:savedPortal.personalizationTemplatesBooth!==false,personalizationBoothWidget:savedPortal.personalizationBoothWidget!==false};

    if(access.role==="ORGANIZER"){

      const guestUrl =
        `${appBaseUrl(req)}/portal/${event.guestToken}`;

      const qrDataUrl =
        await QRCode.toDataURL(
          guestUrl,
          {
            width:900,
            margin:2,
            errorCorrectionLevel:"M"
          }
        );

      guestShare={
        guestUrl,
        qrDataUrl
      };

      let clientDocuments=[];

      try{
        const driveResult=
          await googleService.listEventDocuments(
            req,
            event.id
          );

        clientDocuments=(driveResult.documents||[])
          .filter(f=>
            f.mimeType==="application/pdf" ||
            /\.pdf$/i.test(f.name||"")
          )
          .map(normalizeDriveDocument)
          .filter(f=>f.visibleClient)
          .map(f=>({
            ...f,
            url:
              `/api/guest/${encodeURIComponent(req.params.token)}` +
              `/documents/${encodeURIComponent(f.id)}`
          }));

      }catch(err){
        console.error(
          "Documents portail organisateur :",
          err.message
        );
      }

      clientDocuments=clientDocuments.concat((await lp28WebDocuments(event.id)).filter(d=>d.visibleClient!==false));

      organizerDocuments={
        contract:{
          status:event.contractStatus || "NOT_SENT",

          signed:
            event.contractStatus==="SIGNED",

          signedAt:
            event.contractSignedAt || null,

          signerName:
            event.contractSignerName || null,

          pdfUrl:
            `/api/guest/${encodeURIComponent(req.params.token)}/contract.pdf`,

          signatureUrl:
            event.contractToken
              ? `/signature/${encodeURIComponent(event.contractToken)}`
              : null
        },

        files:clientDocuments,
        invoices:clientDocuments.filter(d=>
          d.type==="INVOICE" ||
          d.type==="DEPOSIT_INVOICE"
        )
      };
    }

    if(access.role==="ORGANIZER"&&organizerDocuments){
      if(!portalPermissions.organizerContract)organizerDocuments.contract=null;
      if(!portalPermissions.organizerDocuments){organizerDocuments.files=[];organizerDocuments.invoices=[];}
      if(!portalPermissions.organizerShare)guestShare=null;
    }

    res.json({
      ok:true,
      portalPermissions,

      event:{
        name:event.name,
        type:event.type,
        date:event.eventDate.toISOString().slice(0,10),

        guestUploadEnabled:
          event.guestUploadEnabled,

        guestVideoEnabled:
          event.guestVideoEnabled,

        guestUploadModerated:
          event.guestUploadModerated,

        showOriginalsToGuests:
          await getShowOriginalsToGuests(event.id),

        fotoshareUrl:
          event.fotoshareUrl
      },

      assistanceVideos:
        videos.map(v=>({
          id:v.id,
          title:v.title,
          url:v.url
        })),

      role:access.role,

      documents:organizerDocuments,

      guestShare,

      support:{
        phone:
          safeSettings.supportPhone || "",

        whatsappUrl:
          safeSettings.whatsappUrl || "",

        googleReviewUrl:
          safeSettings.googleReviewUrl || ""
      }
    });

  }catch(err){
    console.error(
      "Portail organisateur/invité :",
      err
    );

    res.status(500).json({
      ok:false,
      message:"Impossible de charger le portail."
    });
  }
});
// LP28_ORGANIZER_GALLERY_LOCKS_API_V1
app.post("/api/guest/:token/guest-gallery-access", async (req,res)=>{
  try{
    const access=await portalAccessRaw(req.params.token);
    if(!access||access.role!=="ORGANIZER"||!access.event?.portalEnabled){
      return res.status(403).json({ok:false,message:"Accès organisateur requis."});
    }
    const section=String(req.body?.section||"").toUpperCase();
    if(!["PHOTOBOOTH","QR"].includes(section)){
      return res.status(400).json({ok:false,message:"Section invalide."});
    }
    let prep=access.event.preparation;
    if(typeof prep==="string"){try{prep=JSON.parse(prep)}catch{prep={}}}
    if(!prep||typeof prep!=="object"||Array.isArray(prep))prep={};
    const guestAccess=prep.organizerGuestAccess&&typeof prep.organizerGuestAccess==="object"?{...prep.organizerGuestAccess}:{};
    const open=req.body?.open!==false;
    if(section==="PHOTOBOOTH")guestAccess.photoboothOpen=open;
    if(section==="QR")guestAccess.qrGalleryOpen=open;
    const preparation={...prep,organizerGuestAccess:guestAccess};
    await prisma.event.update({where:{id:access.event.id},data:{preparation}});
    res.json({ok:true,guestPhotoboothOpen:guestAccess.photoboothOpen!==false,guestQrGalleryOpen:guestAccess.qrGalleryOpen!==false});
  }catch(err){
    console.error("Mise à jour accès galeries organisateur :",err);
    res.status(500).json({ok:false,message:"Impossible de modifier l’accès des invités."});
  }
});



// LP28_PERSONALIZATION_LINKS_V1
function lp28PersonalizationSecret(){return String(process.env.SESSION_SECRET||process.env.ADMIN_PASSWORD||"lp28-personalization");}
function lp28EncodePersonalizationToken(payload){
  const body=Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig=crypto.createHmac("sha256",lp28PersonalizationSecret()).update(body).digest("base64url");
  return body+"."+sig;
}
function lp28DecodePersonalizationToken(token){
  try{
    const parts=String(token||"").split(".");if(parts.length!==2)return null;
    const expected=crypto.createHmac("sha256",lp28PersonalizationSecret()).update(parts[0]).digest("base64url");
    const a=Buffer.from(parts[1]),b=Buffer.from(expected);if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return null;
    const p=JSON.parse(Buffer.from(parts[0],"base64url").toString("utf8"));
    if(!p?.eventId||!["templates","boothwidget"].includes(p.catalog)||!p.nonce)return null;
    return p;
  }catch{return null;}
}
function lp28Prep(event){let prep=event?.preparation;if(typeof prep==="string"){try{prep=JSON.parse(prep)}catch{prep={}}}return prep&&typeof prep==="object"&&!Array.isArray(prep)?prep:{};}
function lp28PersonalizationPermission(prep,catalog){
  const p=prep?.portalPermissions&&typeof prep.portalPermissions==="object"?prep.portalPermissions:{};
  if(p.personalizationAccess!==true)return false;
  if(catalog==="templates"&&p.personalizationTemplatesBooth===false)return false;
  if(catalog==="boothwidget"&&p.personalizationBoothWidget===false)return false;
  return true;
}
function lp28CatalogLabel(catalog){return catalog==="templates"?"Catalogue N°1 (+22 000 modèles)":"Catalogue N°2 (+15 000 modèles)";}
function lp28CatalogUrl(catalog){return catalog==="templates"?"https://templatesbooth.com/widget-embed/?key=NDc4MQ%3D%3D":"https://locphotobooth28.boothwidget.com";}
function lp28HtmlPage(title,body){return '<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+title+'</title><style>body{margin:0;background:#0b0b0d;color:#f7f7f7;font-family:Arial,sans-serif}.wrap{max-width:1100px;margin:auto;padding:24px}.card{background:#151518;border:1px solid #343438;border-radius:18px;padding:24px}.gold{color:#e6c84f}button{background:#e6c84f;color:#111;border:0;border-radius:12px;padding:13px 18px;font-weight:800;font-size:16px;cursor:pointer}.muted{color:#bbb;line-height:1.55}iframe{width:100%;border:0;background:#fff;border-radius:14px}</style></head><body><div class="wrap">'+body+'</div></body></html>';}

app.post("/api/guest/:token/personalization-link/:catalog",async(req,res)=>{
  try{
    const catalog=String(req.params.catalog||"").toLowerCase();
    if(!["templates","boothwidget"].includes(catalog))return res.status(400).json({ok:false,message:"Catalogue inconnu."});
    const access=await portalAccess(req.params.token);
    if(!access?.event||access.role!=="ORGANIZER"||!access.event.portalEnabled)return res.status(403).json({ok:false,message:"Accès réservé à l’organisateur."});
    const prep=lp28Prep(access.event);
    if(!lp28PersonalizationPermission(prep,catalog))return res.status(403).json({ok:false,message:"L’accès au catalogue n’a pas été validé par Johan."});
    prep.personalizationLinks=prep.personalizationLinks&&typeof prep.personalizationLinks==="object"?prep.personalizationLinks:{};
    let state=prep.personalizationLinks[catalog];
    if(!state||!state.nonce){
      state={nonce:randomToken(18),createdAt:new Date().toISOString(),firstUsedAt:null,expiresAt:null};
      prep.personalizationLinks[catalog]=state;
      await prisma.event.update({where:{id:access.event.id},data:{preparation:prep}});
    }
    if(state.expiresAt&&Date.now()>=new Date(state.expiresAt).getTime())return res.status(410).json({ok:false,message:"Ce lien a expiré. Merci de demander son renouvellement à Location Photobooth 28."});
    const signed=lp28EncodePersonalizationToken({eventId:access.event.id,catalog,nonce:state.nonce});
    const url=req.protocol+"://"+req.get("host")+"/personalization/"+encodeURIComponent(signed);
    res.json({ok:true,url,activated:Boolean(state.firstUsedAt),firstUsedAt:state.firstUsedAt||null,expiresAt:state.expiresAt||null});
  }catch(err){console.error("Lien personnalisation :",err);res.status(500).json({ok:false,message:"Impossible de créer le lien temporaire."});}
});

app.post("/api/events/:id/personalization-renew/:catalog",adminOnly,async(req,res)=>{
  try{
    const catalog=String(req.params.catalog||"").toLowerCase();
    if(!["templates","boothwidget"].includes(catalog))return res.status(400).json({ok:false,message:"Catalogue inconnu."});
    const event=await prisma.event.findUnique({where:{id:req.params.id}});if(!event)return res.status(404).json({ok:false,message:"Événement introuvable."});
    const prep=lp28Prep(event);prep.personalizationLinks=prep.personalizationLinks&&typeof prep.personalizationLinks==="object"?prep.personalizationLinks:{};
    prep.personalizationLinks[catalog]={nonce:randomToken(18),createdAt:new Date().toISOString(),firstUsedAt:null,expiresAt:null};
    await prisma.event.update({where:{id:event.id},data:{preparation:prep}});
    res.json({ok:true,message:"Nouveau jeton créé.",catalog});
  }catch(err){console.error("Renouvellement personnalisation :",err);res.status(500).json({ok:false,message:"Renouvellement impossible."});}
});

app.post("/api/personalization/:signed/activate",async(req,res)=>{
  try{
    const payload=lp28DecodePersonalizationToken(req.params.signed);if(!payload)return res.status(403).json({ok:false,message:"Lien invalide."});
    const event=await prisma.event.findUnique({where:{id:payload.eventId}});if(!event)return res.status(404).json({ok:false,message:"Événement introuvable."});
    const prep=lp28Prep(event);if(!lp28PersonalizationPermission(prep,payload.catalog))return res.status(403).json({ok:false,message:"Accès désactivé."});
    const state=prep?.personalizationLinks?.[payload.catalog];if(!state||state.nonce!==payload.nonce)return res.status(403).json({ok:false,message:"Ce lien a été remplacé. Merci d’utiliser le nouveau lien."});
    if(state.expiresAt&&Date.now()>=new Date(state.expiresAt).getTime())return res.status(410).json({ok:false,message:"Ce lien a expiré. Merci de demander son renouvellement."});
    if(!state.firstUsedAt){
      const now=new Date(),expires=new Date(now.getTime()+7*24*60*60*1000);state.firstUsedAt=now.toISOString();state.expiresAt=expires.toISOString();
      prep.personalizationLinks[payload.catalog]=state;await prisma.event.update({where:{id:event.id},data:{preparation:prep}});
    }
    res.json({ok:true,expiresAt:state.expiresAt});
  }catch(err){console.error("Activation personnalisation :",err);res.status(500).json({ok:false,message:"Activation impossible."});}
});

app.get("/personalization/:signed",async(req,res)=>{
  try{
    res.setHeader("Cache-Control","no-store");
    const payload=lp28DecodePersonalizationToken(req.params.signed);
    if(!payload)return res.status(403).send(lp28HtmlPage("Lien invalide",'<div class="card"><h1>🔒 Lien invalide</h1><p class="muted">Ce lien de personnalisation n’est plus valide.</p></div>'));
    const event=await prisma.event.findUnique({where:{id:payload.eventId}});if(!event)return res.status(404).send(lp28HtmlPage("Lien introuvable",'<div class="card"><h1>🔒 Lien introuvable</h1></div>'));
    const prep=lp28Prep(event);if(!lp28PersonalizationPermission(prep,payload.catalog))return res.status(403).send(lp28HtmlPage("Accès désactivé",'<div class="card"><h1>🔒 Accès désactivé</h1><p class="muted">Merci de contacter Location Photobooth 28.</p></div>'));
    const state=prep?.personalizationLinks?.[payload.catalog];if(!state||state.nonce!==payload.nonce)return res.status(403).send(lp28HtmlPage("Lien remplacé",'<div class="card"><h1>🔒 Ce lien a été remplacé</h1><p class="muted">Merci d’utiliser le nouveau lien transmis par Location Photobooth 28.</p></div>'));
    if(state.expiresAt&&Date.now()>=new Date(state.expiresAt).getTime())return res.status(410).send(lp28HtmlPage("Lien expiré",'<div class="card"><h1>⏳ Accès expiré</h1><p class="muted">Votre accès de 7 jours est terminé. En cas de besoin, merci de demander le renouvellement à Location Photobooth 28.</p></div>'));
    if(!state.firstUsedAt){
      const safeToken=JSON.stringify(String(req.params.signed));
      const body='<div class="card"><div class="gold">LOCATION PHOTOBOOTH 28</div><h1>🔐 Activation de votre accès '+lp28CatalogLabel(payload.catalog)+'</h1><p class="muted">À partir de votre première activation, votre accès au catalogue sera valable pendant <strong>7 jours</strong>. En cas de besoin après ce délai, merci de demander le renouvellement de votre accès à Location Photobooth 28.</p><button id="activate">Activer mon accès pendant 7 jours</button><p id="msg" class="muted"></p></div><script>document.getElementById("activate").onclick=async function(){this.disabled=true;document.getElementById("msg").textContent="Activation…";try{var r=await fetch("/api/personalization/"+encodeURIComponent('+safeToken+')+"/activate",{method:"POST"});var d=await r.json();if(!r.ok)throw new Error(d.message||"Activation impossible");location.reload();}catch(e){document.getElementById("msg").textContent=e.message;this.disabled=false;}};</script>';
      return res.send(lp28HtmlPage("Activation catalogue",body));
    }
    const expiresText=new Date(state.expiresAt).toLocaleDateString("fr-FR",{day:"2-digit",month:"2-digit",year:"numeric"});
    let extra='';
    if(payload.catalog==="templates")extra='<script>window.addEventListener("message",function(event){var iframe=document.getElementById("tbtemp");if(!iframe||event.source!==iframe.contentWindow)return;if(event.origin!=="https://templatesbooth.com")return;var data=event.data||{};if(data.type!=="TB_WIDGET_REDIRECT"||!data.url)return;window.location.href=data.url;});</script>';
    const body='<div class="card" style="margin-bottom:16px"><div class="gold">LOCATION PHOTOBOOTH 28</div><h2>🎨 '+lp28CatalogLabel(payload.catalog)+'</h2><p class="muted">Votre accès temporaire est actif jusqu’au <strong>'+expiresText+'</strong>.</p></div><iframe id="'+(payload.catalog==="templates"?'tbtemp':'bwtemp')+'" src="'+lp28CatalogUrl(payload.catalog)+'" scrolling="yes" style="height:'+(payload.catalog==="templates"?'2200px':'100vh')+';min-height:650px"></iframe>'+extra;
    return res.send(lp28HtmlPage("Catalogue "+lp28CatalogLabel(payload.catalog),body));
  }catch(err){console.error("Affichage personnalisation :",err);return res.status(500).send(lp28HtmlPage("Erreur",'<div class="card"><h1>Erreur</h1><p class="muted">Impossible d’ouvrir ce catalogue.</p></div>'));}
});

app.post("/api/guest/:token/gallery-originals-visibility", async (req,res)=>{
  const access=await portalAccess(req.params.token);

  if(!access||access.role!=="ORGANIZER"||!access.event.portalEnabled){
    return res.status(403).json({
      ok:false,
      message:"Réservé à l'organisateur."
    });
  }

  const show=Boolean(req.body?.show);

  await prisma.appSetting.upsert({
    where:{key:originalsSettingKey(access.event.id)},
    update:{value:String(show)},
    create:{
      key:originalsSettingKey(access.event.id),
      value:String(show)
    }
  });

  res.json({ok:true,showOriginalsToGuests:show});
});

app.get(
  "/api/guest/:token/contract.pdf",
  async (req,res)=>{
    try{

      const access=
        await portalAccess(req.params.token);

      if(
        !access ||
        access.role!=="ORGANIZER" ||
        !access.event.portalEnabled
      ){
        return res.status(403).json({
          ok:false,
          message:"Accès réservé à l'organisateur."
        });
      }

      const event=
        await prisma.event.findUnique({
          where:{
            id:access.event.id
          },

          include:{
            client:true,

            materials:{
              include:{
                material:true
              }
            }
          }
        });

      if(!event){
        return res.status(404).json({
          ok:false,
          message:"Événement introuvable."
        });
      }

      const pdf=
        await contractService.generateContractPdf(
          event
        );

      const safeName=
        String(event.name || "contrat")
          .replace(/[^a-z0-9_-]+/gi,"_")
          .replace(/^_+|_+$/g,"");

      res.setHeader(
        "Content-Type",
        "application/pdf"
      );

      res.setHeader(
        "Content-Disposition",
        `inline; filename="Contrat_${safeName || "evenement"}.pdf"`
      );

      res.send(pdf);

    }catch(err){
      console.error(
        "Contrat portail organisateur :",
        err
      );

      res.status(500).json({
        ok:false,
        message:"Impossible d'ouvrir le contrat."
      });
    }
  }
);
app.get(
  "/api/guest/:token/documents/:fileId",
  async (req,res)=>{
    try{

      const access=
        await portalAccess(req.params.token);

      if(
        !access ||
        access.role!=="ORGANIZER" ||
        !access.event.portalEnabled
      ){
        return res.status(403).end();
      }

      const driveResult=
        await googleService.listEventDocuments(
          req,
          access.event.id
        );

      const document=
        (driveResult.documents || [])
          .map(normalizeDriveDocument)
          .find(f=>
            f.id===req.params.fileId &&
            f.visibleClient
          );

      if(!document){
        return res.status(404).end();
      }

      const stream=
        await googleService.getMemoryFromDrive(
          req,
          document.id
        );

      res.setHeader(
        "Content-Type",
        document.mimeType ||
        "application/pdf"
      );

      res.setHeader(
        "Content-Disposition",
        `inline; filename="${String(document.name || "facture.pdf")
          .replace(/"/g,"") }"`
      );

      stream.on("error",err=>{
        console.error(
          "Lecture facture Drive :",
          err
        );

        if(!res.headersSent){
          res.status(500).end();
        }
      });

      stream.pipe(res);

    }catch(err){
      console.error(
        "Document portail organisateur :",
        err
      );

      if(!res.headersSent){
        res.status(500).end();
      }
    }
  }
);
// ---------------- V8.2.2 : LP28 Memories ----------------
app.use("/memories", express.static(MEMORIES_DIR, {fallthrough:false,maxAge:"1h"}));

app.get("/api/guest/:token/memories", async (req,res)=>{
  const access=await portalAccess(req.params.token);
  if(!access?.event?.portalEnabled)return res.status(404).json({ok:false,message:"Portail indisponible."});

  const showOriginalsToGuests=
    access.role==="ORGANIZER"
      ? true
      : await getShowOriginalsToGuests(access.event.id);

  // V8.5.86 : Photos Borne = LumaBooth/FotoShare ; ici uniquement organisateur + invités.
  const where={
    eventId:access.event.id,
    status:access.role==="ORGANIZER"?{in:["VISIBLE","HIDDEN","PENDING"]}:"VISIBLE",
    uploadedBy:{notIn:["LUMABOOTH_ORIGINAL","LUMABOOTH_PRINT","LUMABOOTH_ANIMATED"]}
  };

  const media=await prisma.memoryMedia.findMany({where,orderBy:{createdAt:"asc"}});
  res.json({
    ok:true,
    role:access.role,
    showOriginalsToGuests,
    media:media.map(m=>safeMedia(m,req.params.token))
  });
});

app.get("/api/guest/:token/memories/:id/thumbnail", async (req,res)=>{
  try{
    const access=await portalAccess(req.params.token);
    if(!access?.event?.portalEnabled)return res.status(404).end();

    const media=await prisma.memoryMedia.findFirst({
      where:{id:req.params.id,eventId:access.event.id}
    });
    if(!media)return res.status(404).end();
    if(access.role!=="ORGANIZER"&&media.status!=="VISIBLE")return res.status(403).end();
    if(access.role!=="ORGANIZER"&&media.uploadedBy==="LUMABOOTH_ORIGINAL"&&!(await getShowOriginalsToGuests(access.event.id)))return res.status(403).end();

    // Drive fournit une miniature optimisée. Le navigateur la télécharge directement
    // depuis Google : les octets de l'image ne transitent donc pas par Render.
    if(media.storageType==="DRIVE"&&media.driveFileId&&media.mediaType==="PHOTO"){
      const thumbnailLink=await googleService.getMemoryThumbnailLink(req,media.driveFileId);
      if(thumbnailLink){
        res.setHeader("Cache-Control","private, max-age=1800");
        return res.redirect(302,thumbnailLink);
      }
    }

    // Repli sûr : aucune galerie cassée si Drive ne propose pas de miniature.
    return res.redirect(302,`/api/guest/${encodeURIComponent(req.params.token)}/memories/${encodeURIComponent(media.id)}/file`);
  }catch(err){
    console.error("Miniature souvenir :",err);
    return res.redirect(302,`/api/guest/${encodeURIComponent(req.params.token)}/memories/${encodeURIComponent(req.params.id)}/file`);
  }
});

app.get("/api/guest/:token/memories/:id/file", async (req,res)=>{
  try{
    const access=await portalAccess(req.params.token);

    if(!access?.event?.portalEnabled){
      return res.status(404).end();
    }

    const media=await prisma.memoryMedia.findFirst({
      where:{
        id:req.params.id,
        eventId:access.event.id
      }
    });

    if(!media){
      return res.status(404).end();
    }

    if(
      access.role!=="ORGANIZER" &&
      media.status!=="VISIBLE"
    ){
      return res.status(403).end();
    }

    if(
      access.role!=="ORGANIZER" &&
      media.uploadedBy==="LUMABOOTH_ORIGINAL" &&
      !(await getShowOriginalsToGuests(access.event.id))
    ){
      return res.status(403).end();
    }

    res.setHeader(
      "Content-Type",
      media.mimeType || "application/octet-stream"
    );

    res.setHeader(
      "Cache-Control",
      "private, max-age=3600"
    );

    if(
      media.storageType==="DRIVE" &&
      media.driveFileId
    ){
      const stream=
        await googleService.getMemoryFromDrive(
          req,
          media.driveFileId
        );

      stream.on("error",err=>{
        console.error("Lecture souvenir Drive :",err);

        if(!res.headersSent){
          res.status(500).end();
        }
      });

      return stream.pipe(res);
    }

    const localPath=
      path.join(MEMORIES_DIR,media.fileName);

    if(!fs.existsSync(localPath)){
      return res.status(404).end();
    }

    return res.sendFile(localPath);

  }catch(err){
    console.error("Lecture souvenir :",err);

    if(!res.headersSent){
      res.status(500).end();
    }
  }
});
app.post(
  "/api/guest/:token/memories/upload",
  memoriesUpload.array("files",100),
  async (req,res)=>{

    const access=
      await portalAccess(req.params.token);

    if(!access?.event?.portalEnabled){
      for(const f of req.files||[]){
        fs.unlink(f.path,()=>{});
      }

      return res.status(404).json({
        ok:false,
        message:"Portail indisponible."
      });
    }

    const files=req.files||[];

    if(!files.length){
      return res.status(400).json({
        ok:false,
        message:"Aucun fichier reçu."
      });
    }

    let uploadedCount=0;

    try{

      for(const f of files){

        const isVideo=
          f.mimetype.startsWith("video/");

        const allowed=
          isVideo
            ? access.event.guestVideoEnabled
            : (
                access.role==="ORGANIZER" ||
                access.event.guestUploadEnabled
              );

        if(!allowed){
          fs.unlink(f.path,()=>{});
          continue;
        }

        try{

          const driveFile=
            await googleService.uploadMemoryToDrive(
              req,
              access.event,
              f
            );

          await prisma.memoryMedia.create({
            data:{
              eventId:access.event.id,
              fileName:f.filename,
              originalName:f.originalname,
              mimeType:f.mimetype,
              sizeBytes:f.size,

              mediaType:
                isVideo ? "VIDEO" : "PHOTO",

              status:
                access.event.guestUploadModerated
                  ? "PENDING"
                  : "VISIBLE",

              uploadedBy:access.role,

              driveFileId:driveFile.id,

              driveUrl:
                driveFile.webViewLink ||
                driveFile.webContentLink ||
                null,

              storageType:"DRIVE"
            }
          });

          uploadedCount++;

        }finally{
          fs.unlink(f.path,()=>{});
        }
      }

      res.json({
        ok:true,
        uploaded:uploadedCount
      });

    }catch(err){

      console.error(
        "Upload souvenir Drive :",
        err
      );

      for(const f of files){
        if(fs.existsSync(f.path)){
          fs.unlink(f.path,()=>{});
        }
      }

      res.status(500).json({
        ok:false,
        message:
          "Impossible d'enregistrer les souvenirs sur Google Drive."
      });
    }
  }
);

app.post("/api/guest/:token/memories/:id/hide", async (req,res)=>{
  const access=await portalAccess(req.params.token);
  if(!access||access.role!=="ORGANIZER")return res.status(403).json({ok:false,message:"RÃ©servÃ© Ã  l'organisateur."});
  const media=await prisma.memoryMedia.findFirst({where:{id:req.params.id,eventId:access.event.id}});
  if(!media)return res.status(404).json({ok:false});
  await prisma.memoryMedia.update({where:{id:media.id},data:{status:"HIDDEN"}}); res.json({ok:true});
});
app.post("/api/guest/:token/memories/:id/show", async (req,res)=>{
  const access=await portalAccess(req.params.token);
  if(!access||access.role!=="ORGANIZER")return res.status(403).json({ok:false,message:"RÃ©servÃ© Ã  l'organisateur."});
  const media=await prisma.memoryMedia.findFirst({where:{id:req.params.id,eventId:access.event.id}});
  if(!media)return res.status(404).json({ok:false});
  await prisma.memoryMedia.update({where:{id:media.id},data:{status:"VISIBLE"}}); res.json({ok:true});
});
app.post("/api/guest/:token/memories/:id/approve", async (req,res)=>{
  const access=await portalAccess(req.params.token);
  if(!access||access.role!=="ORGANIZER")return res.status(403).json({ok:false,message:"RÃ©servÃ© Ã  l'organisateur."});
  const media=await prisma.memoryMedia.findFirst({where:{id:req.params.id,eventId:access.event.id}});
  if(!media)return res.status(404).json({ok:false});
  await prisma.memoryMedia.update({where:{id:media.id},data:{status:"VISIBLE"}}); res.json({ok:true});
});
app.delete("/api/guest/:token/memories/:id", async (req,res)=>{
  const access=await portalAccess(req.params.token);
  if(!access||access.role!=="ORGANIZER")return res.status(403).json({ok:false,message:"RÃ©servÃ© Ã  l'organisateur."});
  if(req.body?.confirmation!=="DELETE")return res.status(400).json({ok:false,message:"Saisissez DELETE en majuscules pour confirmer."});
  const media=await prisma.memoryMedia.findFirst({where:{id:req.params.id,eventId:access.event.id}});
  if(!media)return res.status(404).json({ok:false});
  await prisma.memoryMedia.delete({where:{id:media.id}});
  fs.unlink(path.join(MEMORIES_DIR,media.fileName),()=>{});
  res.json({ok:true});
});


// ---------------- V8.3 ADMIN : Galeries LP28 Memories ----------------

app.get("/api/admin/galleries", moduleViewOnly("galleries"), async (req, res) => {
  const events = await prisma.event.findMany({
    where: { portalEnabled: true },
    orderBy: { eventDate: "desc" },
    include: { memories: true }
  });

  res.json({
    ok: true,
    galleries: events.map(e => {
      const active = e.memories.filter(m => !m.deletedAt);

      return {
        id: e.id,
        name: e.name,
        type: e.type,
        date: e.eventDate.toISOString().slice(0, 10),
        status: e.status || null,
        bookingStatus: e.bookingStatus || null,
        archived: Boolean(e.archived),
        portalExpiresAt: e.portalExpiresAt
          ? e.portalExpiresAt.toISOString().slice(0, 10)
          : null,
        organizerToken: e.organizerToken,
        guestToken: e.guestToken,
        fotoshareUrl: e.fotoshareUrl,
        portalAccessMode: portalAccessMode(e),
        total: active.length,
        photos: active.filter(m => m.mediaType === "PHOTO").length,
        videos: active.filter(m => m.mediaType === "VIDEO").length,
        hidden: active.filter(m => m.status === "HIDDEN").length,
        pending: active.filter(m => m.status === "PENDING").length
      };
    })
  });
});

app.get("/api/admin/galleries/:eventId", moduleViewOnly("galleries"), async (req, res) => {
  const event = await prisma.event.findUnique({
    where: { id: req.params.eventId }
  });

  if (!event) {
    return res.status(404).json({
      ok: false,
      message: "Événement introuvable."
    });
  }

  const media = await prisma.memoryMedia.findMany({
    where: {
      eventId: event.id,
      deletedAt: null
    },
    orderBy: { createdAt: "asc" }
  });

  const mediaWithUrls = media.map(m => ({
  ...m,
  sourceGroup:
      m.uploadedBy==="LUMABOOTH_ORIGINAL"
        ? "ORIGINAL"
        : m.uploadedBy==="LUMABOOTH_ANIMATED"
          ? "ANIMATED"
          : "PRINT_GUEST",

  url:`/api/admin/galleries/media/${encodeURIComponent(m.id)}/file`,
  thumbnailUrl:m.mediaType==="PHOTO"
    ? `/api/admin/galleries/media/${encodeURIComponent(m.id)}/thumbnail`
    : null
}));

  res.json({
    ok: true,
    event: {
      id: event.id,
      name: event.name,
      type: event.type,
      date: event.eventDate.toISOString().slice(0, 10),
      portalExpiresAt: event.portalExpiresAt
        ? event.portalExpiresAt.toISOString().slice(0, 10)
        : null,
      organizerToken: event.organizerToken,
      guestToken: event.guestToken,
      fotoshareUrl: event.fotoshareUrl,
      portalAccessMode: portalAccessMode(event),
      showOriginalsToGuests: await getShowOriginalsToGuests(event.id),
      lumaboothWebhookPath: event.organizerToken
        ? `/api/lumabooth/event/${encodeURIComponent(event.organizerToken)}`
        : null
    },
    media: mediaWithUrls
  });
});

app.get("/api/admin/galleries/media/:id/thumbnail", moduleViewOnly("galleries"), async (req,res)=>{
  try{
    const media=await prisma.memoryMedia.findUnique({where:{id:req.params.id}});
    if(!media)return res.status(404).end();

    if(media.storageType==="DRIVE"&&media.driveFileId&&media.mediaType==="PHOTO"){
      const thumbnailLink=await googleService.getMemoryThumbnailLink(req,media.driveFileId);
      if(thumbnailLink){
        res.setHeader("Cache-Control","private, max-age=1800");
        return res.redirect(302,thumbnailLink);
      }
    }
    return res.redirect(302,`/api/admin/galleries/media/${encodeURIComponent(media.id)}/file`);
  }catch(err){
    console.error("Miniature admin souvenir :",err);
    return res.status(500).end();
  }
});

app.get("/api/admin/galleries/media/:id/file", moduleViewOnly("galleries"), async (req,res)=>{
  try{
    const media=await prisma.memoryMedia.findUnique({where:{id:req.params.id}});
    if(!media)return res.status(404).end();

    res.setHeader("Content-Type",media.mimeType||"application/octet-stream");
    res.setHeader("Cache-Control","private, max-age=3600");

    if(media.storageType==="DRIVE"&&media.driveFileId){
      const stream=await googleService.getMemoryFromDrive(req,media.driveFileId);
      stream.on("error",err=>{
        console.error("Lecture souvenir Drive admin :",err);
        if(!res.headersSent)res.status(500).end();
      });
      return stream.pipe(res);
    }

    const localPath=media.storagePath || path.join(MEMORIES_DIR,media.fileName);
    if(!localPath||!fs.existsSync(localPath))return res.status(404).end();
    return res.sendFile(localPath);
  }catch(err){
    console.error("Lecture souvenir admin :",err);
    if(!res.headersSent)res.status(500).end();
  }
});

app.post("/api/admin/galleries/:eventId/access-mode", adminOnly, async (req,res)=>{
  const mode=String(req.body?.mode||"").trim();
  if(!["OPEN","GUEST_LOCKED","ALL_LOCKED"].includes(mode)){
    return res.status(400).json({ok:false,message:"Mode d’accès invalide."});
  }

  const event=await prisma.event.findUnique({where:{id:req.params.eventId}});
  if(!event)return res.status(404).json({ok:false,message:"Événement introuvable."});

  const preparation=event.preparation&&typeof event.preparation==="object"&&!Array.isArray(event.preparation)
    ? {...event.preparation}
    : {};
  preparation.portalAccessMode=mode;

  await prisma.event.update({
    where:{id:event.id},
    data:{preparation}
  });

  res.json({ok:true,portalAccessMode:mode});
});

app.post("/api/admin/galleries/media/bulk-delete", adminOnly, async (req,res)=>{
  if(String(req.body?.confirmation||"")!=="DELETE"){
    return res.status(400).json({ok:false,message:"Saisissez DELETE pour confirmer."});
  }

  const ids=Array.isArray(req.body?.ids)
    ? [...new Set(req.body.ids.map(x=>String(x||"").trim()).filter(Boolean))].slice(0,1000)
    : [];
  if(!ids.length)return res.status(400).json({ok:false,message:"Aucun fichier sélectionné."});

  const mediaList=await prisma.memoryMedia.findMany({where:{id:{in:ids}}});
  const deleted=[];
  const failed=[];

  for(const media of mediaList){
    try{
      if(media.storageType==="DRIVE"&&media.driveFileId){
        await googleService.deleteMemoryFromDrive(req,media.driveFileId);
      }else{
        const localPath=media.storagePath || (media.fileName?path.join(MEMORIES_DIR,media.fileName):null);
        if(localPath&&fs.existsSync(localPath))fs.unlinkSync(localPath);
      }

      await prisma.memoryMedia.delete({where:{id:media.id}});
      deleted.push(media.id);
    }catch(err){
      console.error("Suppression en lot Memories :",media.id,err.message);
      failed.push({id:media.id,message:err.message||"Suppression impossible."});
    }
  }

  const status=failed.length&&deleted.length===0?500:200;
  res.status(status).json({ok:failed.length===0,deleted,failed});
});

app.post("/api/admin/galleries/media/:id/:action", adminOnly, async (req, res) => {
  const action = req.params.action;

  if (!["hide", "show"].includes(action)) {
    return res.status(400).json({
      ok: false,
      message: "Action invalide."
    });
  }

  const media = await prisma.memoryMedia.update({
    where: { id: req.params.id },
    data: {
      status: action === "hide" ? "HIDDEN" : "VISIBLE"
    }
  });

  res.json({ ok: true, media });
});

app.delete("/api/admin/galleries/media/:id", adminOnly, async (req, res) => {
  if (String(req.body?.confirmation || "") !== "DELETE") {
    return res.status(400).json({ok:false,message:"Saisissez DELETE pour confirmer."});
  }

  const media=await prisma.memoryMedia.findUnique({where:{id:req.params.id}});
  if(!media)return res.status(404).json({ok:false,message:"Souvenir introuvable."});

  try{
    if(media.storageType==="DRIVE"&&media.driveFileId){
      await googleService.deleteMemoryFromDrive(req,media.driveFileId);
    }else{
      const localPath=media.storagePath || (media.fileName?path.join(MEMORIES_DIR,media.fileName):null);
      if(localPath&&fs.existsSync(localPath))fs.unlinkSync(localPath);
    }

    await prisma.memoryMedia.delete({where:{id:media.id}});
    res.json({ok:true});
  }catch(err){
    console.error("Suppression fichier Memories admin :",err);
    return res.status(500).json({
      ok:false,
      message:"Suppression impossible. Le fichier a été conservé dans LP28 pour éviter une désynchronisation avec Google Drive."
    });
  }
});

app.post("/api/admin/galleries/:eventId/expiration", adminOnly, async (req, res) => {
  const value = String(req.body?.portalExpiresAt || "").trim();

  const event = await prisma.event.update({
    where: { id: req.params.eventId },
    data: {
      portalExpiresAt: value
        ? new Date(value + "T12:00:00")
        : null
    }
  });

  res.json({
    ok: true,
    portalExpiresAt: event.portalExpiresAt
  });
});
app.get("/api/collaborators", moduleViewOnly("collaborators"), async (req, res) => {
  const collaborators = await prisma.collaborator.findMany({
    where: {
      active: true
    },
    orderBy: [
      { isDefault: "desc" },
      { firstName: "asc" },
      { lastName: "asc" }
    ]
  });

  res.json({
    ok: true,
    collaborators
  });
});

app.post("/api/collaborators", adminOnly, async (req, res) => {
  const b = req.body || {};

  const firstName = String(b.firstName || "").trim();
  const lastName = String(b.lastName || "").trim() || null;
  const phone = String(b.phone || "").trim() || null;
  const email = String(b.email || "").trim() || null;

  if (!firstName) {
    return res.status(400).json({
      ok: false,
      message: "Le prénom est obligatoire."
    });
  }

  if (b.isDefault) {
    await prisma.collaborator.updateMany({
      data: { isDefault: false }
    });
  }

  const collaborator = await prisma.collaborator.create({
    data: {
      firstName,
      lastName,
      phone,
      email,
      active: b.active !== false,
      isDefault: Boolean(b.isDefault),
      canInstall: b.canInstall !== false,
      canPickup: b.canPickup !== false,
      canManage: b.canManage !== false
    }
  });

  res.json({
    ok: true,
    collaborator
  });
});

app.patch("/api/collaborators/:id", adminOnly, async (req, res) => {
  const b = req.body || {};

  const current = await prisma.collaborator.findUnique({
    where: { id: req.params.id }
  });

  if (!current) {
    return res.status(404).json({
      ok: false,
      message: "Collaborateur introuvable."
    });
  }

  if (b.isDefault === true) {
    await prisma.collaborator.updateMany({
      where: {
        id: { not: req.params.id }
      },
      data: {
        isDefault: false
      }
    });
  }

  const collaborator = await prisma.collaborator.update({
    where: { id: req.params.id },
    data: {
      ...(b.firstName !== undefined
        ? { firstName: String(b.firstName).trim() }
        : {}),
      ...(b.lastName !== undefined
        ? { lastName: String(b.lastName).trim() || null }
        : {}),
      ...(b.phone !== undefined
        ? { phone: String(b.phone).trim() || null }
        : {}),
      ...(b.email !== undefined
        ? { email: String(b.email).trim() || null }
        : {}),
      ...(b.active !== undefined
        ? { active: Boolean(b.active) }
        : {}),
      ...(b.isDefault !== undefined
        ? { isDefault: Boolean(b.isDefault) }
        : {}),
      ...(b.canInstall !== undefined
        ? { canInstall: Boolean(b.canInstall) }
        : {}),
      ...(b.canPickup !== undefined
        ? { canPickup: Boolean(b.canPickup) }
        : {}),
      ...(b.canManage !== undefined
        ? { canManage: Boolean(b.canManage) }
        : {})
    }
  });

  res.json({
    ok: true,
    collaborator
  });
});

app.put("/api/events/:eventId/collaborator-access-permissions", adminOnly, async (req,res)=>{
  const event=await prisma.event.findUnique({where:{id:req.params.eventId}});
  if(!event)return res.status(404).json({ok:false,message:"Événement introuvable."});

  const b=req.body||{};
  const data={
    canSeeClient:b.canSeeClient!==false,
    canSeeContract:b.canSeeContract!==false,
    canSeeInvoice:Boolean(b.canSeeInvoice),
    canSeeBalance:!eventIsGifted(event)&&b.canSeeBalance!==false,
    canManageCaution:b.canManageCaution!==false,
    canSeeInstructions:b.canSeeInstructions!==false
  };

  const updated=await prisma.collaboratorAccess.updateMany({
    where:{eventId:event.id,active:true},
    data
  });

  res.json({ok:true,updated:updated.count,permissions:data});
});

app.post("/api/events/:eventId/collaborator-access", adminOnly, async (req, res) => {
  const b = req.body || {};

  const collaboratorId = String(b.collaboratorId || "").trim();

  if (!collaboratorId) {
    return res.status(400).json({
      ok: false,
      message: "Collaborateur obligatoire."
    });
  }

  const event = await prisma.event.findUnique({
    where: { id: req.params.eventId }
  });

  if (!event) {
    return res.status(404).json({
      ok: false,
      message: "Événement introuvable."
    });
  }

  const collaborator = await prisma.collaborator.findUnique({
    where: { id: collaboratorId }
  });

  if (!collaborator || !collaborator.active) {
    return res.status(404).json({
      ok: false,
      message: "Collaborateur introuvable ou inactif."
    });
  }

  const assignedIds = [
    event.responsibleCollaboratorId,
    event.installerCollaboratorId,
    event.pickupCollaboratorId
  ].filter(Boolean);

  if (!assignedIds.includes(collaboratorId)) {
    return res.status(400).json({
      ok: false,
      message: "Ce collaborateur n'est pas affecté à cette prestation."
    });
  }

  const existing = await prisma.collaboratorAccess.findUnique({
    where: {
      eventId_collaboratorId: {
        eventId: event.id,
        collaboratorId
      }
    }
  });

  const token = existing?.token ||
    crypto.randomBytes(24).toString("hex");

  const access = await prisma.collaboratorAccess.upsert({
    where: {
      eventId_collaboratorId: {
        eventId: event.id,
        collaboratorId
      }
    },

    update: {
      active: true,

      canSeeClient: b.canSeeClient !== false,
      canSeeContract: b.canSeeContract !== false,
      canSeeInvoice: Boolean(b.canSeeInvoice),
      canSeeBalance: !eventIsGifted(event) && Boolean(b.canSeeBalance),
      canManageCaution: b.canManageCaution !== false,
      canSeeInstructions: b.canSeeInstructions !== false,

      missionNotes:
        String(b.missionNotes || "").trim() || null
    },

    create: {
      eventId: event.id,
      collaboratorId,
      token,

      active: true,

      canSeeClient: b.canSeeClient !== false,
      canSeeContract: b.canSeeContract !== false,
      canSeeInvoice: Boolean(b.canSeeInvoice),
      canSeeBalance: !eventIsGifted(event) && Boolean(b.canSeeBalance),
      canManageCaution: b.canManageCaution !== false,
      canSeeInstructions: b.canSeeInstructions !== false,

      missionNotes:
        String(b.missionNotes || "").trim() || null
    }
  });

  const base = appBaseUrl(req);

  const accessUrl =
    `${base}/collaborateur/${access.token}`;

  res.json({
    ok: true,
    access,
    accessUrl
  });
});

app.post("/api/collaborator-access/:id/revoke", adminOnly, async (req, res) => {
  const current = await prisma.collaboratorAccess.findUnique({
    where: { id: req.params.id }
  });

  if (!current) {
    return res.status(404).json({
      ok: false,
      message: "Accès collaborateur introuvable."
    });
  }

  const access = await prisma.collaboratorAccess.update({
    where: { id: req.params.id },
    data: {
      active: false
    }
  });

  res.json({
    ok: true,
    access
  });
});

app.get("/api/collaborator-portal/:token", async (req, res) => {
  const access = await prisma.collaboratorAccess.findUnique({
    where: {
      token: req.params.token
    },
    include: {
      collaborator: true,
      event: {
  include: {
    client: true,

    materials: {
      include: {
        material: true
      }
    },

    collaboratorActions: {
  orderBy: {
    createdAt: "desc"
  }
}
  }
}
    }
  });

  if (!access || !access.active) {
    return res.status(404).json({
      ok: false,
      message: "Accès invalide ou expiré."
    });
  }

  const event = access.event;
  const effectivePermissions=effectiveCollaboratorPermissions(event,access);
  const canSeeOperationalBalance=effectivePermissions.canSeeBalance;
  /* LP28_COLLAB_PREPARATION_V1 */
  let collaboratorPrep=event?.preparation;
  if(typeof collaboratorPrep==="string"){try{collaboratorPrep=JSON.parse(collaboratorPrep)}catch{collaboratorPrep={}}}
  if(!collaboratorPrep||typeof collaboratorPrep!=="object"||Array.isArray(collaboratorPrep))collaboratorPrep={};
let driveDocuments = [];

try {
  const driveResult = await googleService.listEventDocuments(
    req,
    event.id
  );

  driveDocuments = driveResult.documents || [];
} catch (err) {
  console.error(
    "Documents collaborateur :",
    err.message
  );
}
  res.json({
    ok: true,

    collaborator: {
      firstName: access.collaborator.firstName,
      lastName: access.collaborator.lastName
    },

    mission: {
      status: access.status,

      name: event.name,
      type: event.type,

      date: event.eventDate.toISOString().slice(0,10),
      installTime: event.installTime,

      pickupDate: event.pickupDate
        ? event.pickupDate.toISOString().slice(0,10)
        : null,

      pickupTime: event.pickupTime,

      address: event.address,

      materials: event.materials.map(x => ({
        name: x.material.name,
        quantity: x.quantity || 1
      }))
    },

    client: effectivePermissions.canSeeClient
      ? {
          name: event.organizerName,
          firstName: collaboratorPrep.clientFirstName || event.client?.firstName || null,
          phone: event.organizerPhone,
          email: event.organizerEmail
        }
      : null,

    preparation: {
      checklist: collaboratorPrep.checklist && typeof collaboratorPrep.checklist === "object"
        ? collaboratorPrep.checklist
        : {}
    },

    balance: canSeeOperationalBalance
      ? eventOperationalRemaining(event)
      : null,

      balancePaid: canSeeOperationalBalance
  ? event.balancePaid
  : null,

    caution: effectivePermissions.canManageCaution
      ? {
          received: event.cautionReceived,
          returned: event.cautionReturned
        }
      : null,

actions: (event.collaboratorActions || []).map(a => ({
  action: a.action,
  createdAt: a.createdAt
})),

    instructions: effectivePermissions.canSeeInstructions
      ? access.missionNotes
      : null,
documents: {
  contract: effectivePermissions.canSeeContract
    ? {
        available: true,
        signed: event.contractStatus === "SIGNED",
        status: event.contractStatus || "NOT_SENT",
        signedAt: event.contractSignedAt || null,
        signerName: event.contractSignerName || null,
        url:
          `/api/collaborator-portal/${encodeURIComponent(req.params.token)}/contract.pdf`
      }
    : null,

  invoice: effectivePermissions.canSeeInvoice
    ? driveDocuments.find(f =>
        /facture|invoice/i.test(f.name)
      ) || null
    : null
},
    permissions: {
      contract: effectivePermissions.canSeeContract,
      invoice: effectivePermissions.canSeeInvoice,
      balance: canSeeOperationalBalance,
      caution: effectivePermissions.canManageCaution,
      client: effectivePermissions.canSeeClient,
      instructions: effectivePermissions.canSeeInstructions
    }
  });
});

app.post("/api/collaborator-portal/:token/preparation-checklist", async (req,res)=>{
  try{
    const access=await prisma.collaboratorAccess.findUnique({
      where:{token:req.params.token},
      include:{event:true}
    });
    if(!access||!access.active||!access.event){
      return res.status(404).json({ok:false,message:"Accès invalide ou expiré."});
    }
    const incoming=req.body?.checklist;
    if(!incoming||typeof incoming!=="object"||Array.isArray(incoming)){
      return res.status(400).json({ok:false,message:"Check-list invalide."});
    }
    let preparation=access.event.preparation;
    if(typeof preparation==="string"){try{preparation=JSON.parse(preparation)}catch{preparation={}}}
    if(!preparation||typeof preparation!=="object"||Array.isArray(preparation))preparation={};
    const safeChecklist={};
    for(const [rawKey,rawValue] of Object.entries(incoming).slice(0,120)){
      const key=String(rawKey||"").trim().slice(0,180);
      if(key)safeChecklist[key]=rawValue===true;
    }
    const nextPreparation={...preparation,checklist:safeChecklist};
    await prisma.event.update({
      where:{id:access.eventId},
      data:{preparation:nextPreparation}
    });
    return res.json({ok:true,checklist:safeChecklist});
  }catch(err){
    console.error("Checklist préparation collaborateur :",err);
    return res.status(500).json({ok:false,message:"Impossible d'enregistrer la préparation."});
  }
});

app.get(
  "/api/collaborator-portal/:token/contract.pdf",
  async (req,res)=>{
    try{
      const access =
        await prisma.collaboratorAccess.findUnique({
          where:{token:req.params.token},
          include:{
            event:{
              include:{
                client:true,
                materials:{
                  include:{material:true}
                }
              }
            }
          }
        });

      if(!access || !access.active){
        return res.status(404).json({
          ok:false,
          message:"Accès invalide ou expiré."
        });
      }

      const event=access.event;

      if(!event){
        return res.status(404).json({
          ok:false,
          message:"Événement introuvable."
        });
      }

      const effectivePermissions=effectiveCollaboratorPermissions(event,access);

      if(!effectivePermissions.canSeeContract){
        return res.status(403).json({
          ok:false,
          message:"Contrat non autorisé pour ce collaborateur."
        });
      }

      const pdf =
        await contractService.generateContractPdf(event);

      const safeName=
        String(event.name || "contrat")
          .replace(/[^a-z0-9_-]+/gi,"_")
          .replace(/^_+|_+$/g,"");

      res.setHeader(
        "Content-Type",
        "application/pdf"
      );

      res.setHeader(
        "Content-Disposition",
        `inline; filename="Contrat_${safeName || "evenement"}${event.contractStatus==="SIGNED"?"_signe":""}.pdf"`
      );

      res.send(pdf);

    }catch(err){
      console.error(
        "Contrat collaborateur :",
        err
      );

      res.status(500).json({
        ok:false,
        message:"Impossible d'ouvrir le contrat."
      });
    }
  }
);

app.post("/api/collaborator-portal/:token/caution-received", async (req, res) => {
  const access = await prisma.collaboratorAccess.findUnique({
    where: { token: req.params.token },
    include: {
      collaborator: true,
      event: true
    }
  });

  if (!access || !access.active) {
    return res.status(404).json({
      ok: false,
      message: "Accès invalide ou expiré."
    });
  }

  if (!effectiveCollaboratorPermissions(access.event,access).canManageCaution) {
    return res.status(403).json({
      ok: false,
      message: "Gestion de la caution non autorisée."
    });
  }

  const result = await prisma.$transaction(async tx => {
    const event = await tx.event.update({
      where: { id: access.eventId },
      data: {
        cautionReceived: true
      }
    });

    const action = await tx.collaboratorAction.create({
      data: {
        eventId: access.eventId,
        collaboratorId: access.collaboratorId,
        action: "CAUTION_RECEIVED"
      }
    });

    return { event, action };
  });

  res.json({
    ok: true,
    cautionReceived: true,
    action: {
      createdAt: result.action.createdAt,
      collaborator: {
        firstName: access.collaborator.firstName,
        lastName: access.collaborator.lastName
      }
    }
  });
});
app.post("/api/collaborator-portal/:token/caution-returned", async (req, res) => {
  const access = await prisma.collaboratorAccess.findUnique({
    where: { token: req.params.token },
    include: {
      collaborator: true,
      event: true
    }
  });

  if (!access || !access.active) {
    return res.status(404).json({
      ok: false,
      message: "Accès invalide ou expiré."
    });
  }

  if (!effectiveCollaboratorPermissions(access.event,access).canManageCaution) {
    return res.status(403).json({
      ok: false,
      message: "Gestion de la caution non autorisée."
    });
  }

  const result = await prisma.$transaction(async tx => {
    const event = await tx.event.update({
      where: { id: access.eventId },
      data: {
        cautionReturned: true
      }
    });

    const action = await tx.collaboratorAction.create({
      data: {
        eventId: access.eventId,
        collaboratorId: access.collaboratorId,
        action: "CAUTION_RETURNED"
      }
    });

    return { event, action };
  });

  res.json({
    ok: true,
    cautionReturned: true,
    action: {
      createdAt: result.action.createdAt,
      collaborator: {
        firstName: access.collaborator.firstName,
        lastName: access.collaborator.lastName
      }
    }
  });
});
const distDir = path.join(__dirname, "dist");

app.post("/api/collaborator-portal/:token/payment-received", async (req, res) => {
  const access = await prisma.collaboratorAccess.findUnique({
    where: { token: req.params.token },
    include: {
      collaborator: true,
      event: true
    }
  });

  if (!access || !access.active) {
    return res.status(404).json({
      ok: false,
      message: "Accès invalide ou expiré."
    });
  }

  const effectivePermissions=effectiveCollaboratorPermissions(access.event,access);
  if (!effectivePermissions.canSeeBalance) {
    return res.status(403).json({
      ok: false,
      message: "Gestion du règlement non autorisée pour cette prestation."
    });
  }

  if (access.event.balancePaid) {
    return res.status(400).json({
      ok: false,
      message: "La prestation est déjà indiquée comme réglée."
    });
  }

  const result = await prisma.$transaction(async tx => {
    const event = await tx.event.update({
      where: { id: access.eventId },
      data: {
        balancePaid: true,
        balance: 0
      }
    });

    const action = await tx.collaboratorAction.create({
      data: {
        eventId: access.eventId,
        collaboratorId: access.collaboratorId,
        action: "PAYMENT_RECEIVED"
      }
    });

    return { event, action };
  });

  const receivedAmount=eventOperationalRemaining(access.event);
  await addNotification({
    title:"💶 Règlement reçu",
    message:`${access.event.name || "Événement"} — ${access.collaborator.firstName}${access.collaborator.lastName?` ${access.collaborator.lastName}`:""} confirme la réception du règlement${receivedAmount>0?` de ${receivedAmount.toFixed(2).replace(".",",")} €`:""}.`,
    type:"SUCCESS",source:"PAYMENT_RECEIVED",audience:"ADMIN",eventId:access.eventId
  }).catch(err=>console.error("Notification règlement reçu :",err));

  res.json({
    ok: true,
    balancePaid: true,
    balance: 0,
    action: {
      createdAt: result.action.createdAt,
      collaborator: {
        firstName: access.collaborator.firstName,
        lastName: access.collaborator.lastName
      }
    }
  });
});

app.get("/sw.js",(req,res)=>{
  res.type("application/javascript").set("Cache-Control","no-cache").send(`
self.addEventListener("push",event=>{
  let data={};try{data=event.data?event.data.json():{};}catch{}
  const title=data.title||"LP28 Suite";
  const options={body:data.message||"Nouvelle notification",icon:"/icon-192.png",badge:"/icon-192.png",tag:data.notificationId||undefined,renotify:true,data:{url:data.url||"/",eventId:data.eventId||null,deliveryToken:data.deliveryToken||null}};
  const ack=data.deliveryToken?fetch("/api/push/delivery/"+encodeURIComponent(data.deliveryToken)+"/received",{method:"POST"}).catch(()=>null):Promise.resolve();
  event.waitUntil(Promise.all([self.registration.showNotification(title,options),ack]));
});
self.addEventListener("notificationclick",event=>{
  event.notification.close();const url=event.notification.data?.url||"/",token=event.notification.data?.deliveryToken||null;
  const ack=token?fetch("/api/push/delivery/"+encodeURIComponent(token)+"/opened",{method:"POST"}).catch(()=>null):Promise.resolve();
  event.waitUntil(Promise.all([ack,clients.matchAll({type:"window",includeUncontrolled:true}).then(list=>{for(const c of list){if("focus" in c){c.navigate(url).catch(()=>{});return c.focus();}}return clients.openWindow?clients.openWindow(url):null;})]));
});
`);
});
app.use(express.static(distDir));

// LP28 — titres dédiés pour les aperçus WhatsApp / Messenger / SMS.
// Les routes SPA restent inchangées : seul le HTML initial reçoit les métadonnées adaptées.
app.get(["/signature/:token","/portal/:token","/guest/:token"], async (req,res,next)=>{
  try{
    const indexPath=path.join(distDir,"index.html");
    if(!fs.existsSync(indexPath))return next();
    const pathname=String(req.path||"");
    let title="Location Photobooth 28";
    let description="Application Location Photobooth 28";
    if(pathname.startsWith("/signature/")){
      title="Location Photobooth 28 – Signature du contrat";
      description="Consultez et signez votre contrat Location Photobooth 28.";
    }else if(pathname.startsWith("/portal/")){
      const access=await portalAccessRaw(String(req.params.token||""));
      if(access?.role==="GUEST"){
        title="Location Photobooth 28 – Espace Invité";
        description="Accédez à votre espace Invité Location Photobooth 28.";
      }else{
        title="Location Photobooth 28 – Espace Organisateur";
        description="Accédez à votre espace Organisateur Location Photobooth 28.";
      }
    }else if(pathname.startsWith("/guest/")){
      title="Location Photobooth 28 – Espace Invités";
      description="Accédez à l’espace Invités Location Photobooth 28 et aux souvenirs de l’événement.";
    }
    const esc=s=>String(s).replace(/&/g,"&amp;").replace(/"/g,"&quot;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
    const absoluteUrl=(req.protocol+"://"+req.get("host")+req.originalUrl);
    let html=fs.readFileSync(indexPath,"utf8");
    html=html.replace(/<title>[\s\S]*?<\/title>/i,"<title>"+esc(title)+"</title>");
    html=html.replace("</head>",
      '<meta name="description" content="'+esc(description)+'" />'+
      '<meta property="og:type" content="website" />'+
      '<meta property="og:site_name" content="Location Photobooth 28" />'+
      '<meta property="og:title" content="'+esc(title)+'" />'+
      '<meta property="og:description" content="'+esc(description)+'" />'+
      '<meta property="og:url" content="'+esc(absoluteUrl)+'" />'+
      '<meta property="og:image" content="'+esc(req.protocol+"://"+req.get("host")+"/icons/lp28-192.png")+'" />'+
      '<meta name="twitter:card" content="summary" />'+
      '<meta name="twitter:title" content="'+esc(title)+'" />'+
      '<meta name="twitter:description" content="'+esc(description)+'" />'+
      '</head>');
    res.type("html").set("Cache-Control","no-cache").send(html);
  }catch(err){
    console.error("Aperçu lien LP28 :",err.message);
    next();
  }
});

app.get("*", (req, res) => {
  if (req.path.startsWith("/api/")) {
    return res.status(404).json({ ok: false });
  }

  res.sendFile(path.join(distDir, "index.html"));
});

async function startServer() {
  try {
    await ensureCatalog(prisma);
    await ensureV82Settings();
    console.log("Catalogue LP28 vÃ©rifiÃ©.");
  } catch (err) {
    console.error("Catalogue LP28 :", err.message);
  }

  app.listen(PORT, () => {
    console.log(
      `Location Photobooth 28 Suite V8.3.0 lancÃ© sur le port ${PORT}`
    );
  });
}

startServer();
 
