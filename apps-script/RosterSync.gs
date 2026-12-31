// Pass the existing authenticated (op, payload) request helper from the academy's time trigger.
// Run inside the same script lock as phone sync. Do not add credentials here.
function syncRosterChanges_(call) {
  const jobs = call('roster_claim', []);
  if (!Array.isArray(jobs) || !jobs.length) return;
  const fields = 'names,phoneNumbers,memberships,metadata';
  const digits = v => String(v || '').replace(/\D/g,'').replace(/^8210/,'010');
  const groups = new Map(), index = new Map();
  let token;
  do {
    const opts = {pageSize:500, groupFields:'name,groupType'};
    if (token) opts.pageToken = token;
    const page = People.ContactGroups.list(opts);
    for (const g of page.contactGroups || []) if (g.groupType === 'USER_CONTACT_GROUP') groups.set(g.name,g.resourceName);
    token = page.nextPageToken;
  } while (token);
  do {
    const opts = {pageSize:500,personFields:'names,phoneNumbers',sources:['READ_SOURCE_TYPE_CONTACT']};
    if (token) opts.pageToken = token;
    const page = People.People.Connections.list('people/me',opts);
    for (const p of page.connections || []) {
      for (const phone of p.phoneNumbers || []) {
        const num = digits(phone.canonicalForm || phone.value);
        if (!index.has(num)) index.set(num,new Set());
        index.get(num).add(p.resourceName);
      }
    }
    token = page.nextPageToken;
  } while (token);
  const classes = {
    '신일고1':['고1 신일','신일고1','고1 신일고'],
    '신일고2':['고2 신일','신일고2','고2 신일고'],
    '고1 심화':['고1 심화','예비고1 심화','27 윈터 고1 심화'],
    '사대부고2':['고2 사대부고','사대부고2'],
    '고대부고2':['고2 고대부고','고대부고2']
  };
  const states = {leave:['휴원생'],withdrawn:['퇴원생'],prospect:['예비 학생','예비생']};
  const managed = new Set([...Object.values(classes).flat(),...Object.values(states).flat(),'학생','학부모'].map(n=>groups.get(n)).filter(Boolean));
  function target(job) {
    const cls = /고1.*심화/.test(job.className) ? '고1 심화' : String(job.className || '').trim();
    if (!Object.prototype.hasOwnProperty.call(classes,cls)) return null;
    const labels = job.state==='active' ? classes[cls] : states[job.state];
    const label = (labels || []).map(n=>groups.get(n)).find(Boolean);
    let suffix = '';
    if (job.state==='leave') {
      const month = d => Number(String(d).slice(5,7));
      suffix = job.start && job.due && job.start.endsWith('-01') && job.due.endsWith('-01') && month(job.due)===month(job.start)%12+1 && (Date.parse(job.due)-Date.parse(job.start))<=31*86400000
        ? `·${month(job.start)}월 휴원·${month(job.due)}월 복귀 예정`
        : '·휴원·'+(job.due?job.due+' 복귀 예정':'복귀일 미정');
    } else if (job.state==='withdrawn') suffix='·퇴원';
    else if (job.state==='prospect') suffix='·예비';
    return label ? {label,tag:`[${cls}${suffix}]`} : null;
  }
  function update(job,goal,num,parent,relation) {
    const found = index.get(num);
    if (!found || !found.size) return 'missing';
    if (found.size!==1) return 'conflict';
    const resource = Array.from(found)[0];
    const p = People.People.get(resource,{personFields:fields,sources:['READ_SOURCE_TYPE_CONTACT']});
    const numbers = new Set((p.phoneNumbers||[]).map(n=>digits(n.canonicalForm||n.value)));
    if (!numbers.has(num) || numbers.size!==1 || !p.names || p.names.length!==1) return 'conflict';
    const current = p.names[0].displayName || '';
    const base = current.replace(/\[[^\]]*\]/g,'').replace(/\s/g,'');
    const who = base.match(/\(([모부])\)$/);
    if (base.replace(/(?:학부모님?|부모님|보호자|\([모부]\))$/,'')!==job.name.replace(/\s/g,'')) return 'conflict';
    const isParent = !!who || /학부모님?$|부모님$|보호자$/.test(base);
    if (parent!==isParent || (who && relation && who[1]!==relation)) return 'conflict';
    const rel = relation || (who && who[1]);
    const title = job.name + (parent ? (rel?'('+rel+')':' 학부모님'):'') + ' ' + goal.tag;
    const role = groups.get(parent?'학부모':'학생');
    if (!role) return 'conflict';
    const oldGroups = (p.memberships||[]).map(m=>m.contactGroupMembership?.contactGroupResourceName).filter(Boolean);
    const next = new Set(oldGroups.filter(g=>!managed.has(g)));
    next.add(role); next.add(goal.label);
    const mask = [], body = {etag:p.etag,metadata:{sources:p.metadata.sources}};
    if (title!==current) {
      mask.push('names');
      const name = {givenName:title};
      for(const key of ['phoneticGivenName','phoneticFamilyName','phoneticMiddleName','phoneticHonorificPrefix','phoneticHonorificSuffix']) if(p.names[0][key]) name[key]=p.names[0][key];
      body.names=[name];
    }
    if (oldGroups.length!==next.size || oldGroups.some(g=>!next.has(g))) {
      mask.push('memberships');
      body.memberships=Array.from(next,g=>({contactGroupMembership:{contactGroupResourceName:g}}));
    }
    if (mask.length) {
      const updated = People.People.updateContact(body,resource,{updatePersonFields:mask.join(','),personFields:fields});
      const labels = (updated.memberships || []).map(m=>m.contactGroupMembership?.contactGroupResourceName);
      if (updated.names?.[0]?.displayName!==title || [...next].some(k=>!labels.includes(k)) || labels.some(k=>managed.has(k)&&!next.has(k))) return 'retry';
    }
    return 'done';
  }
  const report = [];
  for (const job of jobs) {
    let status='retry';
    try {
      const goal=target(job);
      const entries=[[job.student,false,null],[job.parent,true,job.relation],[job.extraPhone,true,job.extraRelation]].filter(x=>x[0]);
      if (!goal || entries.some(e=>!/^010\d{8}$/.test(e[0])) || new Set(entries.map(e=>e[0])).size!==entries.length) status='conflict';
      else {
        const outcomes=entries.map(e=>update(job,goal,...e));
        status=['retry','missing','conflict'].find(o=>outcomes.includes(o)) || 'done';
      }
    } catch (_) {status='retry';}
    report.push({ticket:job.ticket,status});
  }
  call('roster_ack',report);
}
