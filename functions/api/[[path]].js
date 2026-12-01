// RICH Inspiration Library - API (Cloudflare Pages Functions + KV). Binding: LIBRARY
const JH = { 'content-type': 'application/json', 'cache-control': 'no-store' };
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

const syncStatus = (st, d) => { if (d==='declined' && ['Ready for Review','Revised','Approved'].includes(st)) return 'Changes Requested'; if (d==='approved' && ['Ready for Review','Revised','Changes Requested'].includes(st)) return 'Approved'; if (d==='' && ['Approved','Changes Requested'].includes(st)) return 'Ready for Review'; return st; };
export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, '');
  const kv = env.LIBRARY;
  try {
    if (!kv) return json({ error: 'KV namespace LIBRARY is not bound.' }, 500);

    if (path === 'data' && request.method === 'GET') {
      const [items, clients, cats] = await Promise.all([kv.get('items','json'), kv.get('clients','json'), kv.get('cats','json')]);
      return json({ items: items||[], clients: clients||[], cats: cats||[] });
    }
    if (path === 'items' && request.method === 'PUT') { await kv.put('items', JSON.stringify(await request.json())); return json({ ok:true }); }
    if (path === 'lists' && request.method === 'PUT') { const b=await request.json(); await kv.put('clients',JSON.stringify(b.clients||[])); await kv.put('cats',JSON.stringify(b.cats||[])); return json({ ok:true }); }

    // Albums (team)
    if (path === 'albums' && request.method === 'GET') return json({ albums: (await kv.get('albums','json'))||[] });
    if (path === 'albums' && request.method === 'PUT') { await kv.put('albums', JSON.stringify(await request.json())); return json({ ok:true }); }
    // Album (client, PIN)
    if (path === 'album' && request.method === 'GET') {
      const id = url.searchParams.get('id'); const pin = url.searchParams.get('pin')||'';
      const albums = (await kv.get('albums','json'))||[]; const a = albums.find(x=>x.id===id);
      if (!a) return json({ error:'notfound' }, 404);
      if ((a.pin||'') !== pin) return json({ error:'pin' }, 403);
      const items = (await kv.get('items','json'))||[]; const byId={}; items.forEach(i=>byId[i.id]=i);
      const entries = (a.entries||[]).map(e=>{ const it=byId[e.itemId]||{}; return { itemId:e.itemId, clientNote:e.clientNote||'', platform:it.platform, embedId:it.embedId, shortcode:it.shortcode, url:it.url, short:it.short, mtype:it.mtype, cover:it.cover||'', feedback:(a.feedback&&a.feedback[e.itemId])||{status:'',comments:[]} }; });
      return json({ name:a.name, intro:a.intro||'', entries });
    }
    if (path === 'album-feedback' && request.method === 'POST') {
      const b = await request.json(); const albums=(await kv.get('albums','json'))||[]; const a=albums.find(x=>x.id===b.id);
      if (!a) return json({ error:'notfound' }, 404);
      if ((a.pin||'') !== (b.pin||'')) return json({ error:'pin' }, 403);
      a.feedback=a.feedback||{}; a.feedback[b.itemId]=a.feedback[b.itemId]||{status:'',comments:[]};
      if (b.status!==undefined) a.feedback[b.itemId].status=b.status;
      if (b.comment) a.feedback[b.itemId].comments.push({ t:b.comment, by:b.by||'Client', d:new Date().toISOString() });
      await kv.put('albums', JSON.stringify(albums)); return json({ ok:true });
    }

    // Calendars (team)
    if (path === 'calendars' && request.method === 'GET') { const cals=(await kv.get('calendars','json'))||[]; const rev=(await kv.get('calendars:rev'))||'0'; return json({ calendars: cals, rev }); }
    if (path === 'calendars' && request.method === 'PUT') {
      // Merge-safe save. Client-owned fields (feedback, briefs' fb/status set by client) are taken from the stored copy
      // so an internal tab with stale data can never wipe out newer client activity. A rev mismatch is reported so the
      // caller can refresh; the merged result is still written (last writer wins on agency-owned fields only).
      const incoming = await request.json(); const body = Array.isArray(incoming) ? { calendars: incoming } : incoming;
      const stored = (await kv.get('calendars','json'))||[]; const storedRev=(await kv.get('calendars:rev'))||'0';
      const byId = {}; stored.forEach(c=>byId[c.id]=c);
      const merged = (body.calendars||[]).map(c=>{
        const s = byId[c.id]; if (!s) return c;
        const out = { ...c };
        // Post feedback: union stored + incoming, prefer stored comments (client-owned), keep incoming resolved flags
        out.feedback = { ...(c.feedback||{}) };
        Object.entries(s.feedback||{}).forEach(([pid,sf])=>{
          const inc = out.feedback[pid]||{status:'',comments:[]};
          const incById = {}; (inc.comments||[]).forEach(cm=>{ incById[(cm.d||'')+'|'+(cm.by||'')+'|'+(cm.t||'')]=cm; });
          const comments = (sf.comments||[]).map(cm=>{ const k=(cm.d||'')+'|'+(cm.by||'')+'|'+(cm.t||''); const i=incById[k]; return i && i.resolved!==undefined ? { ...cm, resolved:i.resolved } : cm; });
          out.feedback[pid] = { status: sf.status!==undefined ? sf.status : inc.status, decidedAt: sf.decidedAt, decidedBy: sf.decidedBy, comments };
        });
        // Briefs: client creates/edits/deletes while Submitted; client fb/status transitions are client-owned
        const sBriefs = s.briefs||[]; const iBriefs = c.briefs||[]; const iById={}; iBriefs.forEach(b=>iById[b.id]=b);
        const sById={}; sBriefs.forEach(b=>sById[b.id]=b);
        const mergedBriefs = [];
        const dead = new Set([...(s.deletedBriefIds||[]), ...(c.deletedBriefIds||[])]);
        sBriefs.forEach(sb=>{ const ib=iById[sb.id]; if(!ib){ if(!dead.has(sb.id)) mergedBriefs.push(sb); return; } // stored brief missing from a (possibly stale) snapshot: keep it; deletes go through /api/internal
          const mb = { ...sb, ...ib };
          // client-owned: fb comments/status, approvals, submitted-stage edits
          mb.fb = { ...(ib.fb||{}) }; ['concept','final'].forEach(k=>{ const sf=(sb.fb||{})[k]||{status:'',comments:[]}; const inf=(ib.fb||{})[k]||{status:'',comments:[]}; const incById={}; (inf.comments||[]).forEach(cm=>{incById[(cm.d||'')+'|'+(cm.by||'')+'|'+(cm.t||'')]=cm;}); mb.fb[k]={ status: sf.status, comments:(sf.comments||[]).map(cm=>{const i=incById[(cm.d||'')+'|'+(cm.by||'')+'|'+(cm.t||'')]; return i&&i.resolved!==undefined?{...cm,resolved:i.resolved}:cm;}) }; });
          // if the client advanced status (approvals) after the agency's copy, keep the more advanced status
          const ORDER=['Submitted','Concepts in progress','Concepts ready','Concept approved','Final in progress','Final ready','Approved','Scheduled','Live','Complete'];
          const si=ORDER.indexOf(sb.status), ii=ORDER.indexOf(ib.status);
          if (['Concept approved','Approved'].includes(sb.status) && si>ii) { mb.status=sb.status; mb.conceptApprovedAt=sb.conceptApprovedAt; mb.finalApprovedAt=sb.finalApprovedAt; mb.finalDueAt=sb.finalDueAt; mb.masterDueAt=sb.masterDueAt; mb.approvedBy=sb.approvedBy; }
          if (sb.status==='Submitted' && ib.status==='Submitted') { ['campaignName','carModel','formats','customFormats','langs','startDate','endDate','showDates','copy','usps','price','termsEN','termsAR','refs','concepts','submittedBy','conceptDueAt','cv'].forEach(k=>{ if(sb[k]!==undefined) mb[k]=sb[k]; }); }
          mergedBriefs.push(mb); });
        iBriefs.forEach(ib=>{ if(!sById[ib.id] && !dead.has(ib.id)) mergedBriefs.push(ib); });
        out.briefs = mergedBriefs; out.deletedBriefIds = [...dead].slice(-300); delete out.__knownBriefIds;
        return out;
      });
      // calendars present in stored but missing from incoming were deleted by the caller: honour that only if caller saw them
      const newRev = String(Date.now());
      await kv.put('calendars', JSON.stringify(merged)); await kv.put('calendars:rev', newRev);
      return json({ ok:true, rev:newRev, stale: body.rev!==undefined && String(body.rev)!==String(storedRev), calendars: merged });
    }
    // Calendar (client, PIN)
    if (path === 'calendar' && request.method === 'GET') {
      const id = url.searchParams.get('id'); const pin = url.searchParams.get('pin')||'';
      const cals = (await kv.get('calendars','json'))||[]; const c = cals.find(x=>x.id===id);
      if (!c) return json({ error:'notfound' }, 404);
      if ((c.pin||'') !== pin) return json({ error:'pin' }, 403);
      const items = (await kv.get('items','json'))||[]; const byId={}; items.forEach(i=>byId[i.id]=i);
      const posts = (c.posts||[]).map(p=>{ const r=p.refItemId?byId[p.refItemId]:null;
        return { id:p.id, date:p.date, time:p.time||'', channel:p.channel||'', status:p.status||'', caption:p.caption||'',
          captionEN:p.captionEN||'', captionAR:p.captionAR||'', topic:p.topic||'',
          platforms:p.platforms||[], creativeType:p.creativeType||'', brief:p.brief||'',
          screenshot:p.screenshot||'', assetLink:p.assetLink||'', assets:p.assets||[],
          hasCreativeEN:!!(p.creativesEN||p.hasCreativeEN), hasCreativeAR:!!(p.creativesAR||p.hasCreativeAR),
          creativeENType:p.creativeENType||'image', creativeARType:p.creativeARType||'image',
          carouselEN:p.carouselEN||[], carouselAR:p.carouselAR||[], platformDates:p.platformDates||undefined, markedUpdated:!!p.markedUpdated, isAd:!!p.isAd, cv:p.cv||0, revisedAt:p.revisedAt||null, dimensions:p.dimensions||'',
          ref: r?{platform:r.platform,embedId:r.embedId,shortcode:r.shortcode,url:r.url,short:r.short,mtype:r.mtype,cover:r.cover||''}:null,
          feedback:(c.feedback&&c.feedback[p.id])||{status:'',comments:[]} }; });
      return json({ name:c.name, intro:c.intro||'', calId:id, posts, briefs:c.briefs||[], carModels:c.carModels||[], ads:c.ads||[], briefsOn:!!c.briefsOn });
    }
    if (path === 'calendar-feedback' && request.method === 'POST') {
      const b = await request.json(); const cals=(await kv.get('calendars','json'))||[]; const c=cals.find(x=>x.id===b.id);
      if (!c) return json({ error:'notfound' }, 404);
      if ((c.pin||'') !== (b.pin||'')) return json({ error:'pin' }, 403);
      c.feedback=c.feedback||{}; c.feedback[b.postId]=c.feedback[b.postId]||{status:'',comments:[]};
      if (b.status!==undefined) { const fb=c.feedback[b.postId]; fb.status=b.status; fb.decidedAt=new Date().toISOString(); fb.decidedBy='Client'; const p=(c.posts||[]).find(x=>x.id===b.postId); if (p) p.status=syncStatus(p.status, b.status); }
      if (b.replaceComments) c.feedback[b.postId].comments = b.replaceComments;
      else if (b.comment) { const d=(typeof b.d==='string' && b.d) ? b.d : new Date().toISOString(); const list=c.feedback[b.postId].comments; if (!list.some(x=>x.d===d && x.t===b.comment)) list.push({ t:b.comment, by:b.by||'Client', d, replyTo:b.replyTo!==undefined?b.replyTo:undefined }); }
      await kv.put('calendars', JSON.stringify(cals)); await kv.put('calendars:rev', String(Date.now())); return json({ ok:true });
    }


    // Ad briefs (client, PIN)
    if (path === 'brief-client' && request.method === 'POST') {
      const b = await request.json(); const cals=(await kv.get('calendars','json'))||[]; const c=cals.find(x=>x.id===b.id);
      if (!c) return json({ error:'notfound' }, 404);
      if ((c.pin||'') !== (b.pin||'')) return json({ error:'pin' }, 403);
      c.briefs = c.briefs || [];
      if (b.action === 'create' && b.brief) { if (!c.briefs.some(x=>x.id===b.brief.id)) c.briefs.unshift(b.brief); }
      else if (b.action === 'update' && b.brief) { const i=c.briefs.findIndex(x=>x.id===b.briefId); if (i<0) return json({ error:'notfound' },404); if (c.briefs[i].status!=='Submitted') return json({ error:'locked' },409); const keep=c.briefs[i]; c.briefs[i]={...keep,...b.brief,status:keep.status,history:keep.history,conceptMedia:keep.conceptMedia,finalMedia:keep.finalMedia,fb:keep.fb}; }
      else if (b.action === 'delete') { const x=c.briefs.find(y=>y.id===b.briefId); if (x && x.status!=='Submitted') return json({ error:'locked' },409); c.briefs=c.briefs.filter(y=>y.id!==b.briefId); c.deletedBriefIds=[...(c.deletedBriefIds||[]), b.briefId].slice(-300); }
      else if (b.action === 'feedback') {
        const x=c.briefs.find(y=>y.id===b.briefId); if (!x) return json({ error:'notfound' },404);
        x.fb=x.fb||{}; x.fb[b.kind]=x.fb[b.kind]||{status:'',comments:[]};
        if (b.replaceComments) x.fb[b.kind].comments=b.replaceComments;
        else if (b.comment) x.fb[b.kind].comments.push({ t:b.comment, by:b.by||'Client', d:new Date().toISOString() });
        if (b.status!==undefined) { x.fb[b.kind].status=b.status; if (b.briefStatus) { x.status=b.briefStatus; (x.history=x.history||[]).push({status:b.briefStatus,at:new Date().toISOString(),by:b.by||'Client'}); } x.conceptApprovedAt=b.conceptApprovedAt??x.conceptApprovedAt; x.finalApprovedAt=b.finalApprovedAt??x.finalApprovedAt; x.finalDueAt=b.finalDueAt??x.finalDueAt; x.masterDueAt=b.masterDueAt??x.masterDueAt; x.approvedBy=b.approvedBy??x.approvedBy; }
      } else return json({ error:'bad action' },400);
      await kv.put('calendars', JSON.stringify(cals)); await kv.put('calendars:rev', String(Date.now())); return json({ ok:true });
    }
    // Internal explicit operations (agency side). These write straight to the stored copy so a stale internal tab's
    // next PUT can never undo them: brief delete (tombstoned) and agency replies to client comments.
    if (path === 'internal' && request.method === 'POST') {
      const b = await request.json(); const cals=(await kv.get('calendars','json'))||[]; const c=cals.find(x=>x.id===b.calId);
      if (!c) return json({ error:'notfound' }, 404);
      const ckey = cm => (cm.d||'')+'|'+(cm.by||'')+'|'+(cm.t||'');
      if (b.op === 'decision') { c.feedback=c.feedback||{}; const fb=c.feedback[b.postId]=c.feedback[b.postId]||{status:'',comments:[]}; fb.status=b.status||''; fb.decidedAt=new Date().toISOString(); fb.decidedBy='RICH'; const p=(c.posts||[]).find(x=>x.id===b.postId); if (p) { if (b.postStatus) p.status=b.postStatus; if (b.revisedAt!==undefined) p.revisedAt=b.revisedAt; } }
      else if (b.op === 'brief-delete') { c.briefs=(c.briefs||[]).filter(x=>x.id!==b.briefId); c.deletedBriefIds=[...(c.deletedBriefIds||[]), b.briefId].slice(-300); }
      else if (b.op === 'reply' && b.reply && b.key) {
        let list;
        if (b.postId) { c.feedback=c.feedback||{}; list=(c.feedback[b.postId]||{}).comments||[]; }
        else if (b.briefId) { const x=(c.briefs||[]).find(y=>y.id===b.briefId); list=x && x.fb && x.fb[b.kind] ? (x.fb[b.kind].comments||[]) : []; }
        const cm=(list||[]).find(x=>ckey(x)===ckey(b.key)); if (!cm) return json({ error:'comment not found' }, 404);
        cm.replies=cm.replies||[]; if (!cm.replies.some(r=>r.d===b.reply.d && r.t===b.reply.t)) cm.replies.push({ by:b.reply.by||'RICH', t:String(b.reply.t||'').slice(0,2000), d:b.reply.d||new Date().toISOString() });
      } else return json({ error:'bad op' }, 400);
      const newRev=String(Date.now()); await kv.put('calendars', JSON.stringify(cals)); await kv.put('calendars:rev', newRev);
      return json({ ok:true, rev:newRev, calendars:cals });
    }
    // Creative asset upload/serve (stored per-asset in KV to handle large video files)
    if (path === 'creative-upload' && request.method === 'POST') {
      const ct = request.headers.get('content-type')||'';
      let key, mimeType, data;
      if (ct.includes('application/json')) {
        // Small files via JSON (base64)
        const b = await request.json();
        key = `creative:${b.calId}:${b.postId}:${b.lang}`;
        mimeType = b.mimeType || 'image/jpeg';
        data = Uint8Array.from(atob(b.data), c=>c.charCodeAt(0));
      } else {
        // Large files via binary upload
        const calId = url.searchParams.get('calId');
        const postId = url.searchParams.get('postId');
        const lang = url.searchParams.get('lang');
        mimeType = url.searchParams.get('mime') || 'video/mp4';
        key = `creative:${calId}:${postId}:${lang}`;
        data = new Uint8Array(await request.arrayBuffer());
      }
      // Store binary in KV with metadata
      await kv.put(key, data, { metadata: { mimeType, uploaded: new Date().toISOString() } });
      return json({ ok: true, key });
    }
    if (path === 'creative' && request.method === 'GET') {
      const calId = url.searchParams.get('calId');
      const postId = url.searchParams.get('postId');
      const lang = url.searchParams.get('lang');
      const pin = url.searchParams.get('pin')||'';
      // If PIN provided, verify access
      if (pin) {
        const cals = (await kv.get('calendars','json'))||[];
        const c = cals.find(x=>x.id===calId);
        if (!c || (c.pin||'') !== pin) return json({ error:'forbidden' }, 403);
      }
      const key = `creative:${calId}:${postId}:${lang}`;
      const { value, metadata } = await kv.getWithMetadata(key, { type: 'arrayBuffer' });
      if (!value) return new Response('Not found', { status: 404 });
      const mime = (metadata && metadata.mimeType) || 'application/octet-stream';
      return new Response(value, { status: 200, headers: { 'content-type': mime, 'cache-control': 'public, max-age=31536000, immutable' } });
    }


    // Client edit post content (with PIN auth)
    if (path === 'calendar-edit' && request.method === 'POST') {
      const b = await request.json(); const cals=(await kv.get('calendars','json'))||[]; const c=cals.find(x=>x.id===b.id);
      if (!c) return json({ error:'notfound' }, 404);
      if ((c.pin||'') !== (b.pin||'')) return json({ error:'pin' }, 403);
      const p = (c.posts||[]).find(x=>x.id===b.postId);
      if (!p) return json({ error:'post not found' }, 404);
      if (b.captionEN !== undefined) p.captionEN = b.captionEN;
      if (b.captionAR !== undefined) p.captionAR = b.captionAR;
      if (b.caption !== undefined) p.caption = b.caption;
      await kv.put('calendars', JSON.stringify(cals)); await kv.put('calendars:rev', String(Date.now())); return json({ ok:true });
    }

    // Suggestions (team box; admin gate is client-side PIN)
    if (path === 'suggestions' && request.method === 'GET') return json({ suggestions: (await kv.get('suggestions','json'))||[] });
    if (path === 'suggestions' && request.method === 'PUT') { await kv.put('suggestions', JSON.stringify(await request.json())); return json({ ok:true }); }

    // Link preview
    if (path === 'preview' && request.method === 'GET') {
      const target = url.searchParams.get('url'); if (!target) return json({ image:'' });
      const cacheKey='og:'+target; const cached=await kv.get(cacheKey); if (cached) return json({ image:cached });
      let image = await grab(target);
      if (!image && /instagram\.com/i.test(target)) { const m=target.match(/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/i); if (m) image=await grab('https://www.instagram.com/p/'+m[1]+'/embed/captioned'); }
      const isIG=/instagram\.com/i.test(target);
      await kv.put(cacheKey, image, { expirationTtl: image ? (isIG?86400:2592000) : 1800 });
      return json({ image });
    }
    return json({ error:'Not found' }, 404);
  } catch (e) { return json({ error:String(e) }, 500); }
}
async function grab(u){ try{ const r=await fetch(u,{headers:{'user-agent':UA,'accept':'text/html,*/*'},cf:{cacheTtl:1800}}); const html=await r.text();
  const m=html.match(/<meta[^>]+(?:property|name)=["']og:image(?::secure_url)?["'][^>]+content=["']([^"']+)["']/i)||html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']og:image["']/i)||html.match(/"display_url":"([^"]+)"/)||html.match(/class=["']EmbeddedMediaImage["'][^>]*src=["']([^"']+)["']/i);
  if(m) return m[1].replace(/\\u0026/g,'&').replace(/\\\//g,'/').replace(/&amp;/g,'&'); }catch(e){} return ''; }
function json(o,s=200){ return new Response(JSON.stringify(o),{status:s,headers:JH}); }
