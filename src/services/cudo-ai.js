'use strict';
const cohortLineScope=require('./tk2m-cohort-line-scope');

const db = require('../config/db');
const { sendAgentInstruction, buildDailyResponsibilities } = require('./office-intelligence-agent');
const { ensureAttendanceSchema } = require('./attendance');
const { answerManagementQuestion } = require('./management-intelligence');
const { listFilesForUser, channelAvailability, recentDispatchStatus } = require('./work-dispatch');
const { getMyWorkOverview, getOfficeScorecard, getTargetCentre, getMonthlyImportSummary } = require('./work-operating-model');

const ACTIVE_TASK = "('unread','seen','in_progress')";
const OPEN_INQUIRY = "('open','follow_up','waiting_customer','waiting_network','waiting_supplier')";
const MAX_RESULTS = 100;
const MAX_BATCH_TASKS = 50;
const ASSIGNABLE_SELECTIONS = new Set(['upgrade','birthday','deal','client_followup_activity','followup','unallocated_clients','client_attention']);

function clean(value, max = 5000) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function lower(value) {
  return clean(value, 5000).toLowerCase();
}

function sqlDate(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function sqlDateTime(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${day} ${hh}:${mm}:00`;
}

function timeLabel(value) {
  if (!value) return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return `${String(value.getHours()).padStart(2,'0')}:${String(value.getMinutes()).padStart(2,'0')}`;
  }
  const raw = String(value);
  const match = raw.match(/(?:T|\s)(\d{1,2}):(\d{2})/) || raw.match(/^(\d{1,2}):(\d{2})/);
  return match ? `${String(match[1]).padStart(2,'0')}:${match[2]}` : null;
}

function timeToMinutes(value) {
  const label = timeLabel(value);
  if (!label) return null;
  const [h,m] = label.split(':').map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h*60+m : null;
}

function minutesLabel(value) {
  const total = Math.max(0,Number(value || 0));
  const hours = Math.floor(total/60);
  const minutes = Math.round(total%60);
  return `${hours}h ${String(minutes).padStart(2,'0')}m`;
}

function addDays(date, amount) {
  const d = new Date(date);
  d.setDate(d.getDate() + amount);
  return d;
}

function addMonths(date, amount) {
  const d = new Date(date);
  d.setMonth(d.getMonth() + amount);
  return d;
}

function startOfDay(date = new Date()) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

function endOfDay(date = new Date()) {
  const d = new Date(date);
  d.setHours(23, 59, 59, 999);
  return d;
}

function parsePeriod(message) {
  const q = lower(message);
  const now = new Date();
  let start = startOfDay(now);
  let end = endOfDay(now);
  let label = 'today';

  const months = q.match(/(?:last|past|previous)\s+(\d{1,2})\s+months?/);
  const weeks = q.match(/(?:last|past|previous)\s+(\d{1,2})\s+weeks?/);
  const days = q.match(/(?:last|past|previous)\s+(\d{1,3})\s+days?/);

  if (months) {
    start = startOfDay(addMonths(now, -Math.min(Number(months[1]), 24)));
    label = `the last ${Number(months[1])} months`;
  } else if (weeks) {
    start = startOfDay(addDays(now, -Math.min(Number(weeks[1]) * 7, 730)));
    label = `the last ${Number(weeks[1])} weeks`;
  } else if (days) {
    start = startOfDay(addDays(now, -Math.min(Number(days[1]), 730)));
    label = `the last ${Number(days[1])} days`;
  } else if (/last\s+month|past\s+month|previous\s+month/.test(q)) {
    start = startOfDay(addMonths(now, -1));
    label = 'the last month';
  } else if (/last\s+week|past\s+week|previous\s+week/.test(q)) {
    start = startOfDay(addDays(now, -7));
    label = 'the last week';
  } else if (/yesterday/.test(q)) {
    start = startOfDay(addDays(now, -1));
    end = endOfDay(addDays(now, -1));
    label = 'yesterday';
  } else if (/this\s+week/.test(q)) {
    const weekday = (now.getDay() + 6) % 7;
    start = startOfDay(addDays(now, -weekday));
    label = 'this week';
  } else if (/this\s+month/.test(q)) {
    start = new Date(now.getFullYear(), now.getMonth(), 1);
    label = 'this month';
  } else if (/last\s+year|past\s+year|previous\s+year/.test(q)) {
    start = startOfDay(addMonths(now, -12));
    label = 'the last year';
  } else if (/today/.test(q)) {
    label = 'today';
  } else {
    start = startOfDay(addMonths(now, -6));
    label = 'the last 6 months';
  }

  return { start, end, startSql: sqlDate(start), endSql: sqlDate(end), label };
}

function nextWeekday(target, base = new Date()) {
  const d = new Date(base);
  const delta = (target - d.getDay() + 7) % 7 || 7;
  d.setDate(d.getDate() + delta);
  return d;
}

function parseDueAt(message) {
  const q = lower(message);
  const now = new Date();
  let due = null;

  if (/\btoday\b/.test(q)) due = new Date(now);
  if (/\btomorrow\b/.test(q)) due = addDays(now, 1);
  const weekdayMap = { sunday:0, monday:1, tuesday:2, wednesday:3, thursday:4, friday:5, saturday:6 };
  for (const [name, day] of Object.entries(weekdayMap)) {
    if (q.includes(name)) {
      due = nextWeekday(day, now);
      break;
    }
  }

  const dateMatch = q.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  if (dateMatch) due = new Date(Number(dateMatch[1]), Number(dateMatch[2]) - 1, Number(dateMatch[3]));

  if (!due) return null;

  const timeMatch =
    q.match(/\b([01]?\d|2[0-3])(?::|h)([0-5]\d)\b/)
    || q.match(/\b([01]?\d|2[0-3])\s*(?:am|pm)\b/)
    || q.match(/\bat\s+([01]?\d|2[0-3])\b/);
  let hour = 16;
  let minute = 0;
  if (timeMatch) {
    hour = Number(timeMatch[1]);
    minute = timeMatch[2] ? Number(timeMatch[2]) : 0;
    if (/pm\b/.test(timeMatch[0]) && hour < 12) hour += 12;
    if (/am\b/.test(timeMatch[0]) && hour === 12) hour = 0;
  }
  due.setHours(hour, minute, 0, 0);
  return sqlDateTime(due);
}

function looksLikeDispatchDeadlineContinuation(message) {
  const q = lower(message);
  if (!q) return false;
  if (parseDueAt(message)) return true;
  return (
    /\b(?:deadline|due)\b/.test(q)
    || /\b(?:today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.test(q)
    || /\b(?:[01]?\d|2[0-3])(?::[0-5]\d|h[0-5]\d)\b/.test(q)
    || /\b(?:[01]?\d|2[0-3])\s*(?:am|pm)\b/.test(q)
  );
}

async function activeStaff() {
  const [rows] = await db.execute(`SELECT id,full_name,email,contact_number,username,role
    FROM staff_users WHERE is_active=1 ORDER BY full_name`);
  return rows;
}

function normaliseName(value) {
  return lower(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function shortStaffName(value) {
  const raw = clean(value,255);
  if (!raw) return '';
  if (/^(unassigned|unknown)$/i.test(raw)) return raw;
  const source = raw.includes('@') ? raw.split('@')[0] : raw;
  return source.split(/[\s._-]+/).filter(Boolean)[0] || raw;
}

function displayStaff(staff) {
  if (!staff) return '';
  return shortStaffName(staff.full_name || staff.username || staff.email);
}

function phoneticToken(value) {
  return normaliseName(value)
    .replace(/\s+/g, '')
    .replace(/ph/g, 'f')
    .replace(/ck/g, 'k')
    .replace(/qu/g, 'k')
    .replace(/y/g, 'i')
    .replace(/(.)\1+/g, '$1');
}

function levenshtein(a, b) {
  const left = String(a || '');
  const right = String(b || '');
  if (!left.length) return right.length;
  if (!right.length) return left.length;
  const prev = Array.from({ length:right.length + 1 }, (_,i) => i);
  const curr = new Array(right.length + 1);
  for (let i=1;i<=left.length;i+=1) {
    curr[0]=i;
    for (let j=1;j<=right.length;j+=1) {
      const cost = left[i-1] === right[j-1] ? 0 : 1;
      curr[j] = Math.min(curr[j-1]+1, prev[j]+1, prev[j-1]+cost);
    }
    for (let j=0;j<=right.length;j+=1) prev[j]=curr[j];
  }
  return prev[right.length];
}

function nameSimilarity(a, b) {
  const left = phoneticToken(a);
  const right = phoneticToken(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  const max = Math.max(left.length,right.length);
  return Math.max(0,1-(levenshtein(left,right)/max));
}

const STAFF_NAME_STOP_WORDS = new Set([
  'the','this','that','there','these','those','with','from','into','onto','show','look','find','check','client','clients',
  'customer','customers','account','accounts','need','needs','needed','attention','service','serviced','contact','follow',
  'followup','work','task','tasks','item','items','thing','things','today','tomorrow','overdue','outstanding','open',
  'please','about','what','which','where','when','why','who','how','our','your','their','database','crm','office','reason',
  'any','all','some','more','must','should','could','would','give','assign','reassign','move','allocate','first','next',
  'rest','remaining','due','before','after','month','week','day'
]);

function staffFuzzyAllowed(message) {
  const q = normaliseName(message);
  if (!q) return false;
  const words = q.split(/\s+/).filter(Boolean);
  if (/\b(?:staff|person|member|assigned|assignee|responsible|owner|agent)\b/.test(q)) return true;
  for (let i=0;i<words.length-1;i+=1) {
    if (!['for','to','by','from'].includes(words[i])) continue;
    const next = words[i+1];
    if (next && next.length >= 3 && !STAFF_NAME_STOP_WORDS.has(next)) return true;
  }
  if (/\bwhat\s+(?:has|does)\s+[a-z][a-z'-]{2,}\b/.test(q)) return true;
  return false;
}

function scoreNameMatch(message, staff) {
  const q = normaliseName(message);
  const allowFuzzy = staffFuzzyAllowed(message);
  const words = q.split(/\s+/).filter(word => word.length >= 3 && !STAFF_NAME_STOP_WORDS.has(word));
  const rawValues = [
    staff.full_name,
    staff.username,
    staff.email && String(staff.email).split('@')[0]
  ].filter(Boolean);

  let best = { score:0, matchedText:null, matchedCandidate:null, exact:false };
  for (const rawValue of rawValues) {
    const value = normaliseName(rawValue);
    if (!value) continue;
    if (q === value || q.includes(` ${value} `) || q.startsWith(`${value} `) || q.endsWith(` ${value}`)) {
      return { score:1, matchedText:value, matchedCandidate:rawValue, exact:true };
    }
    const candidateWords = value.split(/\s+/).filter(word => word.length >= 3);
    for (const candidate of candidateWords) {
      for (const word of words) {
        if (word === candidate) {
          const exact = { score:1, matchedText:word, matchedCandidate:candidate, exact:true };
          if (exact.score > best.score) best = exact;
          continue;
        }
        if (!allowFuzzy) continue;
        const score = nameSimilarity(word,candidate);
        if (score > best.score) {
          best = { score, matchedText:word, matchedCandidate:candidate, exact:false };
        }
      }
    }
  }
  return best;
}

async function resolveStaffMatch(message, fallbackId = null) {
  const staff = await activeStaff();
  const ranked = staff
    .map(row => ({ staff:row, ...scoreNameMatch(message,row) }))
    .sort((a,b) => b.score-a.score);

  const best = ranked[0] || null;
  const second = ranked[1] || null;
  const fallback = fallbackId ? staff.find(row => Number(row.id) === Number(fallbackId)) || null : null;

  if (!best || best.score < 0.68) {
    return fallback
      ? { staff:fallback, confidence:1, exact:true, needsConfirmation:false, matchedText:null, candidates:[] }
      : { staff:null, confidence:0, exact:false, needsConfirmation:false, matchedText:null, candidates:[] };
  }

  const margin = best.score - Number(second?.score || 0);
  const confident = best.exact || best.score >= 0.95 || (best.score >= 0.79 && margin >= 0.08);
  return {
    staff:best.staff,
    confidence:Number(best.score.toFixed(3)),
    exact:Boolean(best.exact),
    needsConfirmation:!confident,
    matchedText:best.matchedText,
    candidates:ranked.slice(0,3).filter(item => item.score >= 0.6).map(item => ({
      id:Number(item.staff.id),
      name:item.staff.full_name || item.staff.username || item.staff.email,
      confidence:Number(item.score.toFixed(3))
    }))
  };
}

async function resolveStaff(message, fallbackId = null) {
  const match = await resolveStaffMatch(message,fallbackId);
  return match.staff && !match.needsConfirmation ? match.staff : null;
}

const NUMBER_WORDS = Object.freeze({
  one:1,two:2,three:3,four:4,five:5,six:6,seven:7,eight:8,nine:9,ten:10,
  eleven:11,twelve:12,thirteen:13,fourteen:14,fifteen:15,sixteen:16,seventeen:17,
  eighteen:18,nineteen:19,twenty:20,thirty:30,forty:40,fifty:50
});

function numberWordsToDigits(value) {
  return String(value || '').replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty)\b/gi,
    word => String(NUMBER_WORDS[String(word).toLowerCase()] || word));
}

function parseIndexSelector(value, remaining, total, singleStaff = false) {
  const text = lower(numberWordsToDigits(value));
  const available = Array.isArray(remaining) ? remaining.slice() : [];
  const limit = Math.min(Number(total || 0), MAX_BATCH_TASKS);
  const valid = index => Number.isInteger(index) && index >= 1 && index <= limit;

  if (/\b(?:the\s+)?(?:rest|remaining)\b/.test(text)) return available;
  const range = text.match(/\b(\d{1,2})\s*(?:-|to|through)\s*(\d{1,2})\b/);
  if (range) {
    const start = Math.min(Number(range[1]),Number(range[2]));
    const end = Math.max(Number(range[1]),Number(range[2]));
    return Array.from({length:end-start+1},(_,i)=>start+i).filter(valid);
  }
  const first = text.match(/\bfirst\s+(\d{1,2})\b/);
  if (first) return Array.from({length:Math.min(Number(first[1]),limit)},(_,i)=>i+1).filter(valid);
  const next = text.match(/\bnext\s+(\d{1,2})\b/);
  if (next) return available.slice(0,Math.min(Number(next[1]),available.length));

  const explicit = text.match(/\b(?:number|item|items)\s+([\d\s,]+(?:and\s+\d{1,2})?)/);
  if (explicit) return [...explicit[1].matchAll(/\d{1,2}/g)].map(m=>Number(m[0])).filter(valid);

  const nums = [...text.matchAll(/\b\d{1,2}\b/g)].map(m=>Number(m[0])).filter(valid);
  if (nums.length >= 2 && /,|\band\b/.test(text)) return [...new Set(nums)];
  if (nums.length === 1) {
    const count = nums[0];
    if (/\b(?:number|item)\b/.test(text)) return valid(count) ? [count] : [];
    return available.slice(0,Math.min(count,available.length));
  }
  return singleStaff ? available : [];
}

function clientAssignmentIntent(message,state) {
  const selection = state && state.selection;
  if (!selection || !ASSIGNABLE_SELECTIONS.has(selection.kind) || !Array.isArray(selection.items) || !selection.items.some(item=>Number(item.clientId||0))) return false;
  if (state && state.assignmentDraft && Array.isArray(state.assignmentDraft.groups) && state.assignmentDraft.groups.length && (
    parseDueAt(message) || /\b(?:deadline|due|today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.test(lower(message))
  )) return true;
  const q=lower(message);
  if (/\btasks?\b/.test(q) && !/\b(?:reassign|move|allocate|ownership|customer|client)\b/.test(q)) return false;
  return /\b(?:assign|reassign|give|move|allocate)\b/.test(q);
}

function staffAliasList(staff) {
  const values=[staff.full_name,staff.username,staff.email && String(staff.email).split('@')[0]].filter(Boolean);
  const aliases=[];
  for (const value of values) {
    const normalised=normaliseName(value);
    if (!normalised) continue;
    aliases.push(normalised);
    const first=normalised.split(/\s+/)[0];
    if (first && first.length>=3) aliases.push(first);
  }
  return [...new Set(aliases)].sort((a,b)=>b.length-a.length);
}

async function allocationGroups(message,selection) {
  const items=Array.isArray(selection.items)?selection.items.slice(0,MAX_BATCH_TASKS):[];
  const staffRows=await activeStaff();
  const normal=normaliseName(numberWordsToDigits(message));
  const mentions=[];
  for (const staff of staffRows) {
    for (const alias of staffAliasList(staff)) {
      const index=normal.indexOf(alias);
      if (index>=0) mentions.push({staff,alias,start:index,end:index+alias.length});
    }
  }
  mentions.sort((a,b)=>a.start-b.start || b.alias.length-a.alias.length);
  const unique=[];
  for (const mention of mentions) {
    if (unique.some(row=>mention.start>=row.start && mention.end<=row.end)) continue;
    unique.push(mention);
  }

  if (!unique.length) {
    const match=await resolveStaffMatch(message,selection.staffId||null);
    if (!match.staff) return {error:'Tell me which staff member should receive these customers.'};
    if (match.needsConfirmation) {
      const name=match.staff.full_name||match.staff.username||match.staff.email;
      return {error:'I think that staff name means '+name+'. Please use the full staff name so I do not assign customers to the wrong person.'};
    }
    unique.push({staff:match.staff,alias:'',start:normal.length,end:normal.length});
  }

  const remaining=Array.from({length:items.length},(_,i)=>i+1);
  const used=new Set();
  const groups=[];
  for (let i=0;i<unique.length;i+=1) {
    const mention=unique[i];
    const previousEnd=i===0?0:unique[i-1].end;
    const prefix=normal.slice(previousEnd,mention.start);
    const nextStart=i===unique.length-1?normal.length:unique[i+1].start;
    const suffix=normal.slice(mention.end,nextStart);
    const selector=/\b(?:first|next|rest|remaining|number|item|items|\d)\b/.test(prefix)?prefix:suffix;
    const available=remaining.filter(n=>!used.has(n));
    const indexes=parseIndexSelector(selector,available,items.length,unique.length===1).filter(n=>!used.has(n));
    if (!indexes.length) {
      const staffName=mention.staff.full_name||mention.staff.username||mention.staff.email;
      return {error:'I found '+shortStaffName(staffName)+', but I could not tell which numbered results should go to them. Say “first 5”, “1 to 5”, “items 1, 3 and 7”, or “the rest”.'};
    }
    indexes.forEach(n=>used.add(n));
    groups.push({
      staffId:Number(mention.staff.id),
      staffName:mention.staff.full_name||mention.staff.username||mention.staff.email,
      items:indexes.map(n=>Object.assign({},items[n-1],{resultNumber:n}))
    });
  }
  return {groups,unassignedIndexes:remaining.filter(n=>!used.has(n))};
}

async function prepareClientReassignment(message,state) {
  const selection=state && state.selection;
  if (!selection || !ASSIGNABLE_SELECTIONS.has(selection.kind)) {
    return {intent:'assignment',text:'Find the customer work first, then tell me how you want it divided between staff.',rows:[],actions:[],state:state||{selection:null}};
  }

  let groups=state && state.assignmentDraft && state.assignmentDraft.groups;
  let unassignedIndexes=(state && state.assignmentDraft && state.assignmentDraft.unassignedIndexes)||[];
  if (!groups || /\b(?:assign|reassign|give|move|allocate)\b/.test(lower(message))) {
    const parsed=await allocationGroups(message,selection);
    if (parsed.error) return {intent:'assignment',text:parsed.error,rows:[],actions:[],state};
    groups=parsed.groups;
    unassignedIndexes=parsed.unassignedIndexes;
  }

  const dueAt=parseDueAt(message)||(state && state.assignmentDraft && state.assignmentDraft.dueAt)||null;
  const q=lower(message);
  const priority=/\burgent\b/.test(q)?'urgent':/\bhigh\b/.test(q)?'high':((state && state.assignmentDraft && state.assignmentDraft.priority)||'normal');
  const selectedCount=groups.reduce((sum,group)=>sum+group.items.length,0);
  const summary=groups.map(group=>group.items.length+' to '+shortStaffName(group.staffName)).join(' · ');
  const previewRows=groups.flatMap(group=>group.items.map(item=>({
    id:item.resultNumber,
    title:'#'+item.resultNumber+' '+item.title,
    detail:(shortStaffName(group.staffName)+' · '+(item.detail||'')).replace(/ · $/,''),
    meta:item.dueAt?'Source due '+String(item.dueAt).slice(0,10):''
  })));

  if (!dueAt) {
    return {
      intent:'assignment',
      text:'I have '+selectedCount+' customer item'+(selectedCount===1?'':'s')+' ready: '+summary+'. '+(unassignedIndexes.length?(unassignedIndexes.length+' result'+(unassignedIndexes.length===1?' is':'s are')+' still unassigned. '):'')+'Tell me the follow-up deadline, for example “Friday 15:00”. Nothing has changed yet.',
      rows:previewRows.slice(0,MAX_BATCH_TASKS),
      grouped:Object.fromEntries(groups.map(group=>[shortStaffName(group.staffName),group.items.length])),
      actions:['cancel_action'],
      state:Object.assign({},state,{assignmentDraft:{groups,unassignedIndexes,priority,dueAt:null}})
    };
  }

  return {
    intent:'assignment',
    text:'Ready to assign '+selectedCount+' customer item'+(selectedCount===1?'':'s')+': '+summary+'. Follow-up deadline: '+dueAt.slice(0,16).replace(' ',' at ')+'. '+(unassignedIndexes.length?(unassignedIndexes.length+' result'+(unassignedIndexes.length===1?' remains':'s remain')+' unchanged. '):'')+'I will update the CRM ownership, create monitored tasks and keep the normal deadline follow-up active. Nothing changes until you confirm.',
    rows:previewRows.slice(0,MAX_BATCH_TASKS),
    grouped:Object.fromEntries(groups.map(group=>[shortStaffName(group.staffName),group.items.length])),
    actions:['confirm_reassignment','cancel_action'],
    pendingAction:{type:'reassign_client_work',sourceKind:selection.kind,groups,dueAt,priority},
    state:Object.assign({},state,{assignmentDraft:{groups,unassignedIndexes,priority,dueAt}})
  };
}

function resultState(kind, rows, staff, extra = {}) {
  return {
    selection: {
      kind,
      staffId: staff ? Number(staff.id) : null,
      staffName: staff ? (staff.full_name || staff.username || staff.email) : null,
      items: rows.slice(0, MAX_BATCH_TASKS).map(row => ({
        id: Number(row.id || row.client_id || row.item_id || 0) || null,
        clientId: Number(
          row.client_id
          || (['birthday','upgrade','client_followup_activity','unallocated_clients','client_attention'].includes(kind) ? row.id : 0)
          || 0
        ) || null,
        sourceKind:clean(row.source_type || kind,50) || kind,
        title: clean(row.title || row.client_name || row.customer_name || row.primary_text || 'Item', 180),
        detail: clean(row.detail || row.package_name || row.reason || row.query_text || row.status || '', 600),
        dueAt: row.due_at || row.next_upgrade_date || row.follow_up_at || row.scheduled_at || null,
        assignedTo: Number(row.assigned_staff_id || row.assigned_to || 0) || null,
        assignedName: clean(row.staff_name || '', 180) || null
      })),
      ...extra
    }
  };
}

function clientAttentionIntent(message) {
  const q = lower(message);
  const subject = /\b(?:clients?|customers?|accounts?|items?|records?|people)\b/.test(q);
  const attention = /\b(?:need(?:s|ing)?\s+(?:some\s+)?attention|requires?\s+attention|attention\s+needed|need(?:s)?\s+service|service\s+needed|(?:must|should)\s+(?:we\s+)?(?:be\s+)?contact(?:ed)?|need(?:s)?\s+(?:to\s+be\s+)?contact(?:ed)?|need(?:s)?\s+(?:a\s+)?follow[- ]?up|(?:must|should)\s+(?:we\s+)?follow[- ]?up|slipping\s+through|neglect(?:ed|ing)?)\b/.test(q);
  if (subject && attention) return true;
  if (/\bwho\b.*\b(?:needs?|requires?)\b.*\b(?:attention|service|contact|follow[- ]?up)\b/.test(q)) return true;
  if (/\bwhat\b.*\b(?:needs?|requires?)\b.*\battention\b/.test(q)) return true;
  return false;
}

function detectIntent(message) {
  const q = lower(message);
  const clientWords = /\b(?:client|clients|customer|customers)\b/;
  const followedWords = /\bfollow(?:ed|ing)?[- ]?up\b|\bfollow[- ]?ups\b|\bcontact(?:ed|ing)?\b|\bphoned\b|\bcalled\b|\bspoke\s+to\b|\bspoken\s+to\b/;

  if (/this\s+customer|current\s+customer|what('?s| is)\s+outstanding\s+(here|for\s+this)|who\s+last\s+spoke/.test(q)) return 'context';
  if (/\bbirthdays?\b/.test(q)) return 'birthdays';
  if (
    /\battendance\b/.test(q)
    || /\bat\s+work\b/.test(q)
    || /\bworking\s+(?:now|today)\b/.test(q)
    || /\bclock(?:ed|ing)?\s*(?:in|out)\b/.test(q)
    || /\bnot\s+clocked\s+in\b/.test(q)
    || /\bhasn'?t\s+clocked\s+in\b/.test(q)
    || /\babsent\b/.test(q)
    || /\bdid\s+not\s+come\s+(?:in|to\s+work)\b/.test(q)
    || /\bdidn'?t\s+come\s+(?:in|to\s+work)\b/.test(q)
    || /\b(?:came|come|arriv(?:e|ed))\s+in?\s*late\b/.test(q)
    || /\b(?:late|left\s+early|leave\s+early|leaving\s+early)\b/.test(q)
    || /\bwhat\s+time.*\b(?:arrive|arrived|came\s+in|come\s+in|leave|left)\b/.test(q)
    || /\bwhen.*\b(?:arrive|arrived|clock\s*in|leave|left|clock\s*out)\b/.test(q)
    || /\b(?:longest|shortest)\s+(?:day|shift)\b/.test(q)
    || /\bworked\s+(?:the\s+)?(?:longest|shortest|most|least)\b/.test(q)
    || /\bwho.*\b(?:at|in)\s+(?:the\s+)?shop\b/.test(q)
    || /\bwho\s+is\s+(?:in|working)\s+today\b/.test(q)
  ) return 'attendance';
  if (/\b(?:my\s+work|what\s+must\s+i\s+do|what\s+do\s+i\s+need\s+to\s+do)\b/.test(q)) return 'my_work';
  if (/\b(?:targets?|target\s+centre|against\s+target|target\s+progress)\b/.test(q)) return 'targets';
  if (/\b(?:office\s+scorecard|staff\s+scorecard|scorecard|who\s+did\s+what)\b/.test(q)
    || /\bwho\b.*\b(?:most|least)\b.*\b(?:outstanding\s+tasks?|overdue\s+upgrades?|tasks?\s+completed)\b/.test(q)) return 'office_scorecard';
  if (/\b(?:monthly\s+import|import\s+summary|what\s+did\s+we\s+import|what\s+was\s+imported|import\s+problems?|import\s+exceptions?)\b/.test(q)
    || /\b(?:new\s+clients?|upgrades?|new\s+lines?)\b.*\bimport(?:ed)?\b/.test(q)) return 'import_summary';
  if (/\bupgrades?\b/.test(q)) return 'upgrades';
  if (/\bdeals?\b|\bprospects?\b|opportunit/.test(q)) return 'deals';
  if (clientAttentionIntent(message)) return 'client_attention';
  if (
    /\b(?:files?|documents?|dispatch(?:es)?)\b.*\b(?:reply|replied|respond|responded|opened|seen|complete|completed|overdue|status)\b/.test(q)
    || /\bwho\b.*\b(?:hasn'?t|has not|not)\b.*\b(?:reply|replied|respond|responded)\b/.test(q)
    || /\bwhat\b.*\b(?:sent|dispatch)\b.*\b(?:yesterday|today|week)\b/.test(q)
  ) return 'dispatch_status';
  if (
    clientWords.test(q)
    && (
      /\bunallocat(?:ed|ion)\b/.test(q)
      || /\bunassign(?:ed|ed)?\b/.test(q)
      || /\bnot\s+(?:been\s+)?allocat(?:ed|ed)\b/.test(q)
      || /\bnot\s+assign(?:ed|ed)\b/.test(q)
      || /\bwithout\s+(?:a\s+)?staff\b/.test(q)
      || /\bno\s+(?:staff|owner|assignee)\b/.test(q)
      || /\bneed(?:s|ing)?\s+(?:to\s+be\s+)?allocat(?:ed|ion)\b/.test(q)
    )
  ) return 'unallocated_clients';
  if (
    /\b(?:complete|incomplete)\s+clients?\b/.test(q)
    || /\bclients?\b.*\b(?:missing\s+(?:email|e-mail|id|identity)|updated|added|new)\b/.test(q)
    || /\bhow\s+many\s+clients?\b.*\b(?:has|have|does)\b/.test(q)
    || /\btasks?\b.*\b(?:given|received|completed|done)\b/.test(q)
    || /\bqueries?\b.*\b(?:time|longest|most|stuck|stalled|progress)\b/.test(q)
    || /\bpackage\b.*\b(?:most|top|written|sold|popular)\b/.test(q)
    || /\b(?:town|towns|area|areas)\b.*\bclients?\b/.test(q)
    || /\bwhere\s+are\s+our\s+clients?\b/.test(q)
    || /\bwhere\s+should\s+we\s+focus\b/.test(q)
    || /\b(?:mailbox|email summary|emails? yesterday|dealsheet|deal sheet)\b/.test(q)
    || /\bweekly\s+stats?\b/.test(q)
  ) return 'management_intelligence';
  if (clientWords.test(q) && followedWords.test(q)) return 'client_followup_activity';
  if (followedWords.test(q) || /\bcallbacks?\b|\bcall\s+back\b/.test(q)) return 'followups';
  if (
    (/\b(?:work|jobs?|things?)\b/.test(q) && /\b(?:left|outstanding|open|still|today|to\s+do|todo)\b/.test(q))
    || /what\s+(?:work|jobs?).*\btoday\b/.test(q)
    || /what\s+(?:has|does).*(?:left|to\s+do).*\btoday\b/.test(q)
  ) return 'office_work';
  if (/\btasks?\b|unfinished|outstanding\s+tasks?|overdue\s+tasks?/.test(q)) return 'tasks';
  if (/\bstaff\s+activity\b|\bactivity\b|what\s+did|\bperformance\b|\bproductivity\b/.test(q)) return 'staff';
  return null;
}

async function queryAttendanceManagement(message) {
  await ensureAttendanceSchema();
  const q = lower(message);
  const workingNowQuestion = /\b(?:at\s+work\s+now|working\s+now|currently\s+(?:at\s+work|working)|who\s+is\s+in\s+now)\b/.test(q);
  const targetYesterday = !workingNowQuestion && /\byesterday\b/.test(q);
  const targetExpr = targetYesterday ? 'DATE_SUB(CURRENT_DATE(),INTERVAL 1 DAY)' : 'CURRENT_DATE()';
  const targetLabel = targetYesterday ? 'yesterday' : 'today';
  const staff = await resolveStaff(message);

  const [[settings]] = await db.execute(`SELECT timezone,late_grace_minutes
    FROM attendance_settings WHERE id=1 LIMIT 1`);
  const [[schedule]] = await db.execute(`SELECT iso_day,day_name,is_workday,start_time,end_time,break_minutes
    FROM attendance_schedule_days
    WHERE iso_day=WEEKDAY(${targetExpr})+1 LIMIT 1`);

  const [rows] = await db.execute(`SELECT
      su.id,
      COALESCE(NULLIF(su.full_name,''),NULLIF(CONCAT_WS(' ',su.first_name,su.surname),''),su.email) staff_name,
      su.email,su.role,
      COUNT(a.id) session_count,
      MIN(a.clock_in_at) first_in,
      MAX(a.clock_out_at) last_out,
      MAX(CASE WHEN a.status='active' AND a.work_date=CURRENT_DATE() THEN 1 ELSE 0 END) working_now,
      COALESCE(SUM(
        CASE WHEN a.id IS NULL THEN 0
          WHEN a.clock_out_at IS NOT NULL THEN GREATEST(0,TIMESTAMPDIFF(MINUTE,a.clock_in_at,a.clock_out_at))
          WHEN a.work_date=CURRENT_DATE() THEN GREATEST(0,TIMESTAMPDIFF(MINUTE,a.clock_in_at,NOW()))
          ELSE 0 END
      ),0) worked_minutes,
      (SELECT GROUP_CONCAT(DISTINCT lt.name ORDER BY lt.name SEPARATOR ', ')
        FROM staff_leave_records l
        JOIN leave_types lt ON lt.id=l.leave_type_id
        WHERE l.staff_id=su.id
          AND l.status='approved'
          AND ${targetExpr} BETWEEN l.start_date AND l.end_date) leave_type
    FROM staff_users su
    LEFT JOIN attendance_sessions a
      ON a.staff_id=su.id AND a.work_date=${targetExpr}
    WHERE su.is_active=1
    GROUP BY su.id,staff_name,su.email,su.role
    ORDER BY staff_name`);

  const configuredSchedule = Boolean(
    schedule
    && Number(schedule.is_workday)
    && schedule.start_time
    && schedule.end_time
  );
  const graceMinutes = Number(settings?.late_grace_minutes || 0);
  const expectedStart = configuredSchedule ? timeToMinutes(schedule.start_time) : null;
  const expectedEnd = configuredSchedule ? timeToMinutes(schedule.end_time) : null;

  const allStaff = rows.map(row => {
    const item = {
      ...row,
      session_count:Number(row.session_count || 0),
      working_now:Boolean(Number(row.working_now || 0)),
      worked_minutes:Number(row.worked_minutes || 0),
      on_leave:Boolean(row.leave_type)
    };
    item.present = item.session_count > 0;
    const firstMinutes = timeToMinutes(item.first_in);
    const lastMinutes = timeToMinutes(item.last_out);
    item.late = Boolean(configuredSchedule && item.present && firstMinutes != null && firstMinutes > expectedStart + graceMinutes);
    item.left_early = Boolean(configuredSchedule && item.present && !item.working_now && lastMinutes != null && lastMinutes < expectedEnd);
    return item;
  });
  const team = staff ? allStaff.filter(row => Number(row.id)===Number(staff.id)) : allStaff;

  const present = allStaff.filter(row => row.present);
  const workingNow = allStaff.filter(row => row.working_now);
  const onLeave = allStaff.filter(row => row.on_leave);
  const noClockIn = allStaff.filter(row => !row.present && !row.on_leave);
  const late = allStaff.filter(row => row.late);
  const early = allStaff.filter(row => row.left_early);

  const allQuestion = /\ball\s+(?:the\s+)?staff\b|\ball\s+staff\s+members\b|\beveryone\b|\beverybody\b|\bwhole\s+team\b/.test(q);
  const absentQuestion = /\babsent\b|\bnot\s+at\s+work\b|\bdid\s+not\s+come\b|\bdidn'?t\s+come\b|\bnot\s+clocked\s+in\b|\bhasn'?t\s+clocked\s+in\b/.test(q);
  const lateQuestion = /\blate\b/.test(q) && !/\btoo\s+late\b/.test(q);
  const earlyQuestion = /\bleft\s+early\b|\bleave\s+early\b|\bleaving\s+early\b|\bclocked\s+out\s+early\b/.test(q);
  const arrivalQuestion = /\bwhat\s+time.*\b(?:arrive|arrived|came\s+in|come\s+in|clock(?:ed)?\s*in)\b/.test(q)
    || /\bwhen.*\b(?:arrive|arrived|clock\s*in)\b/.test(q);
  const departureQuestion = /\bwhat\s+time.*\b(?:leave|left|clock(?:ed)?\s*out)\b/.test(q)
    || /\bwhen.*\b(?:leave|left|clock\s*out)\b/.test(q);
  const longestQuestion = /\blongest\b|\bworked\s+(?:the\s+)?most\b/.test(q);
  const shortestQuestion = /\bshortest\b|\bworked\s+(?:the\s+)?least\b/.test(q);

  function rowForUi(row) {
    const status = row.on_leave
      ? `On leave: ${row.leave_type}`
      : row.working_now
        ? 'Working now'
        : row.present
          ? 'Clocked out'
          : 'No clock-in';
    const detail = [
      status,
      row.first_in ? `In ${timeLabel(row.first_in)}` : null,
      row.last_out ? `Out ${timeLabel(row.last_out)}` : null,
      row.present ? `Worked ${minutesLabel(row.worked_minutes)}` : null
    ].filter(Boolean).join(' · ');
    return {
      id:row.id,
      title:shortStaffName(row.staff_name || row.email) || `Staff #${row.id}`,
      detail,
      meta:row.late ? 'Late' : row.left_early ? 'Left early' : targetLabel
    };
  }

  const scheduleText = configuredSchedule
    ? `${schedule.day_name}: ${timeLabel(schedule.start_time)}–${timeLabel(schedule.end_time)}, ${graceMinutes} min late grace`
    : `${schedule?.day_name || targetLabel}: no working-hours schedule configured`;
  const evidence = {
    summary:`Checked ${allStaff.length} active staff in staff_users against attendance_sessions for ${targetLabel}; approved leave was checked in staff_leave_records. Schedule: ${scheduleText}.`,
    sources:['staff_users','attendance_sessions','attendance_settings','attendance_schedule_days','staff_leave_records']
  };

  if (staff && team.length===0) {
    return {
      intent:'attendance',
      text:`I found ${displayStaff(staff)}, but there is no active staff record to compare against attendance.`,
      rows:[],actions:['open_agent'],evidence,state:{selection:null}
    };
  }

  if (staff) {
    const row = team[0];
    const name = shortStaffName(row.staff_name || staff.full_name || staff.username || staff.email);
    if (arrivalQuestion) {
      const text = row.first_in
        ? `${name} first clocked in at ${timeLabel(row.first_in)} ${targetLabel}.${row.late ? ' That is after the configured late threshold.' : ''}`
        : row.on_leave
          ? `${name} has no clock-in ${targetLabel} and is recorded as on approved ${row.leave_type}.`
          : `${name} has no clock-in record ${targetLabel}.`;
      return {intent:'attendance',text,rows:[rowForUi(row)],actions:['open_agent'],evidence,state:{selection:{kind:'attendance',staffId:Number(row.id),staffName:name,items:[]}}};
    }
    if (departureQuestion) {
      const text = row.working_now
        ? `${name} is still clocked in now, so there is no final clock-out time yet.`
        : row.last_out
          ? `${name} last clocked out at ${timeLabel(row.last_out)} ${targetLabel}.${row.left_early ? ' That is before the configured finish time.' : ''}`
          : row.on_leave
            ? `${name} has no clock-out ${targetLabel} and is recorded as on approved ${row.leave_type}.`
            : `${name} has no clock-out record ${targetLabel}.`;
      return {intent:'attendance',text,rows:[rowForUi(row)],actions:['open_agent'],evidence,state:{selection:{kind:'attendance',staffId:Number(row.id),staffName:name,items:[]}}};
    }

    const text = row.working_now
      ? `${name} is currently at work. First clock-in ${targetLabel} was ${timeLabel(row.first_in)}.`
      : row.present
        ? `${name} was at work ${targetLabel}; first clock-in was ${timeLabel(row.first_in)}${row.last_out ? ` and last clock-out was ${timeLabel(row.last_out)}` : ''}.`
        : row.on_leave
          ? `${name} has no attendance session ${targetLabel} and is recorded as on approved ${row.leave_type}.`
          : `${name} has no clock-in record ${targetLabel}.`;
    return {intent:'attendance',text,rows:[rowForUi(row)],actions:['open_agent'],evidence,state:{selection:{kind:'attendance',staffId:Number(row.id),staffName:name,items:[]}}};
  }

  let selected = allStaff;
  let text;

  if (workingNowQuestion) {
    selected = workingNow;
    text = workingNow.length
      ? `${workingNow.length} of ${allStaff.length} active staff are clocked in and working now.`
      : `No active staff are currently clocked in.`;
  } else if (absentQuestion) {
    selected = noClockIn;
    text = noClockIn.length
      ? `${noClockIn.length} active staff member${noClockIn.length===1?' has':'s have'} no clock-in ${targetLabel} and ${onLeave.length} ${onLeave.length===1?'is':'are'} on approved leave.`
      : `Every active staff member is accounted for ${targetLabel}: ${present.length} clocked in and ${onLeave.length} on approved leave.`;
  } else if (lateQuestion) {
    if (!configuredSchedule) {
      selected = present;
      text = `I can show the actual clock-in times for ${targetLabel}, but I cannot determine who was late because expected start/end times are not configured for this day.`;
    } else {
      selected = late;
      text = late.length
        ? `${late.length} staff member${late.length===1?'':'s'} clocked in after ${timeLabel(schedule.start_time)} plus the ${graceMinutes}-minute grace period ${targetLabel}.`
        : `No staff clocked in after the configured late threshold ${targetLabel}.`;
    }
  } else if (earlyQuestion) {
    if (!configuredSchedule) {
      selected = present;
      text = `I can show the actual clock-out times for ${targetLabel}, but I cannot determine who left early because expected start/end times are not configured for this day.`;
    } else {
      selected = early;
      text = early.length
        ? `${early.length} staff member${early.length===1?'':'s'} last clocked out before the configured ${timeLabel(schedule.end_time)} finish time ${targetLabel}.`
        : `No completed attendance record shows a staff member leaving before the configured finish time ${targetLabel}.`;
    }
  } else if (longestQuestion || shortestQuestion) {
    const worked = present.filter(row => Number(row.worked_minutes)>0).sort((a,b)=>Number(b.worked_minutes)-Number(a.worked_minutes));
    if (shortestQuestion) worked.reverse();
    selected = worked;
    const first = worked[0];
    text = first
      ? `${first.staff_name} has the ${longestQuestion?'longest':'shortest'} recorded working time ${targetLabel} at ${minutesLabel(first.worked_minutes)}.`
      : `There are no completed or active attendance sessions to compare for ${targetLabel}.`;
  } else if (allQuestion) {
    const allPresent = allStaff.length>0 && present.length===allStaff.length;
    selected = allStaff.filter(row => Number(row.session_count || 0)===0);
    text = allPresent
      ? `Yes. All ${allStaff.length} active staff members have a clock-in record ${targetLabel}.`
      : `No. ${present.length} of ${allStaff.length} active staff members have a clock-in record ${targetLabel}. ${onLeave.length} ${onLeave.length===1?'is':'are'} on approved leave and ${noClockIn.length} ${noClockIn.length===1?'has':'have'} no clock-in and no approved leave record.`;
  } else {
    text = `${present.length} of ${allStaff.length} active staff clocked in ${targetLabel}; ${workingNow.length} are working now, ${onLeave.length} are on approved leave, and ${noClockIn.length} have no clock-in or leave record.`;
    selected = allStaff;
  }

  return {
    intent:'attendance',
    text,
    rows:selected.slice(0,20).map(rowForUi),
    actions:selected.length>20?['show_all','open_agent']:['open_agent'],
    evidence,
    grouped:{
      'Clocked in':present.length,
      'Working now':workingNow.length,
      'Approved leave':onLeave.length,
      'No clock-in':noClockIn.length,
      'Late':configuredSchedule?late.length:0,
      'Left early':configuredSchedule?early.length:0
    },
    state:{selection:{kind:'attendance',staffId:null,staffName:null,items:[]}}
  };
}

async function queryUnallocatedClients() {
  const activeClientFilter = `c.is_active=1 AND COALESCE(c.line_status,'active')<>'cancelled'`;
  const assignmentMatch = `(
    ca.client_id=c.id
    OR (
      COALESCE(ca.account_number,'')<>''
      AND COALESCE(c.account_number,'')<>''
      AND ca.account_number=c.account_number AND ${cohortLineScope.fallbackGuard('ca')}
    )
  )`;

  const [[summary]] = await db.execute(`SELECT
      COUNT(DISTINCT c.id) total_active,
      COUNT(DISTINCT CASE WHEN EXISTS(
        SELECT 1 FROM client_assignments ca
        WHERE ca.is_active=1 AND ${assignmentMatch}
      ) THEN c.id END) allocated,
      COUNT(DISTINCT CASE WHEN NOT EXISTS(
        SELECT 1 FROM client_assignments ca
        WHERE ca.is_active=1 AND ${assignmentMatch}
      ) THEN c.id END) unallocated
    FROM clients c
    WHERE ${activeClientFilter}`);

  const [rows] = await db.execute(`SELECT
      c.id,c.id client_id,c.client_name,c.cell_number,c.account_number,c.package_name,c.created_at,c.lifecycle_status
    FROM clients c
    WHERE ${activeClientFilter}
      AND NOT EXISTS(
        SELECT 1 FROM client_assignments ca
        WHERE ca.is_active=1 AND ${assignmentMatch}
      )
    ORDER BY c.created_at ASC,c.client_name ASC
    LIMIT ${MAX_RESULTS}`);

  const total = Number(summary?.total_active || 0);
  const allocated = Number(summary?.allocated || 0);
  const unallocated = Number(summary?.unallocated || 0);
  const text = unallocated
    ? `There are ${unallocated} active client${unallocated===1?'':'s'} in the CRM with no active staff allocation. ${allocated} of ${total} active clients are allocated.`
    : `I checked ${total} active clients in the CRM and found 0 without an active staff allocation.`;

  return {
    intent:'unallocated_clients',
    text,
    rows:rows.slice(0,20).map(row=>({
      id:row.id,
      title:row.client_name || `Client #${row.id}`,
      detail:[row.account_number,row.cell_number,row.package_name,row.lifecycle_status].filter(Boolean).join(' · '),
      meta:row.created_at ? `In CRM since ${sqlDate(row.created_at)}` : ''
    })),
    actions:rows.length ? ['show_all','open_agent'] : ['open_agent'],
    evidence:{
      summary:`Checked ${total} active CRM clients against active client assignments: ${allocated} allocated, ${unallocated} unallocated.`,
      sources:['clients','client_assignments']
    },
    state:resultState('unallocated_clients',rows,null,{total,allocated,unallocated})
  };
}

async function queryClientAttention(message) {
  const staff = await resolveStaff(message);
  const attention = new Map();

  function add(row,{type,label,rank,dueAt=null,detail=null}={}) {
    const clientId = Number(row?.client_id || row?.id || 0);
    if (!clientId) return;
    let item = attention.get(clientId);
    if (!item) {
      item = {
        id:clientId,
        client_id:clientId,
        client_name:row.client_name || row.customer_name || `Client #${clientId}`,
        cell_number:row.cell_number || row.contact_number || null,
        account_number:row.account_number || null,
        reasons:[],
        rank:Number(rank || 99),
        due_at:dueAt || null,
        assigned_staff_id:null,
        staff_name:'Unassigned',
        source_type:'client_attention'
      };
      attention.set(clientId,item);
    }
    item.rank=Math.min(item.rank,Number(rank || 99));
    if (dueAt && (!item.due_at || new Date(dueAt) < new Date(item.due_at))) item.due_at=dueAt;
    const reason={type:type || 'attention',label:clean(label,220),detail:clean(detail,300),dueAt:dueAt || null};
    if (reason.label && !item.reasons.some(existing=>existing.type===reason.type && existing.label===reason.label)) item.reasons.push(reason);
  }

  const [upgrades] = await db.execute(`SELECT c.id client_id,c.client_name,c.cell_number,c.account_number,c.next_upgrade_date,
      DATEDIFF(CURRENT_DATE(),DATE(c.next_upgrade_date)) days_overdue
    FROM crm_v_master_actionable_upgrades c
    WHERE c.is_active=1
      AND COALESCE(c.line_status,'active')<>'cancelled'
      AND c.next_upgrade_date IS NOT NULL
      AND DATE(c.next_upgrade_date)<CURRENT_DATE()
    ORDER BY c.next_upgrade_date ASC`);
  for (const row of upgrades) add(row,{
    type:'upgrade',
    label:`Upgrade overdue by ${Math.max(1,Number(row.days_overdue||0))} day${Number(row.days_overdue||0)===1?'':'s'}`,
    rank:40,
    dueAt:row.next_upgrade_date
  });

  const [followups] = await db.execute(`SELECT c.id client_id,c.client_name,c.cell_number,c.account_number,
      f.scheduled_at,f.reason
    FROM customer_followups f
    JOIN clients c ON c.id=f.client_id
    WHERE c.is_active=1
      AND COALESCE(c.line_status,'active')<>'cancelled'
      AND COALESCE(f.status,'') NOT IN ('completed','cancelled','canceled')
      AND f.scheduled_at IS NOT NULL
      AND f.scheduled_at<NOW()
    ORDER BY f.scheduled_at ASC`);
  for (const row of followups) add(row,{
    type:'follow_up',
    label:`Follow-up overdue since ${sqlDate(row.scheduled_at) || 'an earlier date'}`,
    rank:10,
    dueAt:row.scheduled_at,
    detail:row.reason
  });

  const [callbacks] = await db.execute(`SELECT c.id client_id,c.client_name,c.cell_number,c.account_number,
      cb.scheduled_at,cb.reason
    FROM customer_callbacks cb
    JOIN clients c ON c.id=cb.client_id
    WHERE c.is_active=1
      AND COALESCE(c.line_status,'active')<>'cancelled'
      AND COALESCE(cb.status,'') NOT IN ('completed','cancelled','canceled')
      AND cb.scheduled_at IS NOT NULL
      AND cb.scheduled_at<NOW()
    ORDER BY cb.scheduled_at ASC`);
  for (const row of callbacks) add(row,{
    type:'callback',
    label:`Callback overdue since ${sqlDate(row.scheduled_at) || 'an earlier date'}`,
    rank:10,
    dueAt:row.scheduled_at,
    detail:row.reason
  });

  const [inquiries] = await db.execute(`SELECT c.id client_id,c.client_name,c.cell_number,c.account_number,
      i.follow_up_at,i.query_text,i.status
    FROM inquiries i
    JOIN clients c ON c.id=i.client_id
    WHERE c.is_active=1
      AND COALESCE(c.line_status,'active')<>'cancelled'
      AND i.status IN ${OPEN_INQUIRY}
    ORDER BY i.follow_up_at IS NULL,i.follow_up_at ASC,i.created_at ASC`);
  for (const row of inquiries) add(row,{
    type:'inquiry',
    label:row.follow_up_at && new Date(row.follow_up_at).getTime()<Date.now()
      ? `Open inquiry overdue since ${sqlDate(row.follow_up_at) || 'an earlier date'}`
      : 'Open inquiry needs attention',
    rank:20,
    dueAt:row.follow_up_at,
    detail:row.query_text || row.status
  });

  const [tasks] = await db.execute(`SELECT c.id client_id,c.client_name,c.cell_number,c.account_number,
      t.due_at,t.title
    FROM staff_tasks t
    JOIN clients c ON c.id=t.related_client_id
    WHERE c.is_active=1
      AND COALESCE(c.line_status,'active')<>'cancelled'
      AND t.status IN ${ACTIVE_TASK}
      AND t.due_at IS NOT NULL
      AND t.due_at<NOW()
    ORDER BY t.due_at ASC`);
  for (const row of tasks) add(row,{
    type:'task',
    label:`Customer task overdue since ${sqlDate(row.due_at) || 'an earlier date'}`,
    rank:30,
    dueAt:row.due_at,
    detail:row.title
  });

  const birthdayWindow = Array.from({length:8},(_,i)=>`DATE_FORMAT(DATE_SUB(CURRENT_DATE(),INTERVAL ${i} DAY),'%m-%d')`).join(',');
  const [birthdays] = await db.execute(`SELECT c.id client_id,c.client_name,c.cell_number,c.account_number,c.birthday
    FROM clients c
    WHERE c.is_active=1
      AND COALESCE(c.line_status,'active')<>'cancelled'
      AND c.birthday IS NOT NULL
      AND DATE_FORMAT(c.birthday,'%m-%d') IN (${birthdayWindow})
      AND NOT EXISTS(
        SELECT 1 FROM customer_followups f
        WHERE f.client_id=c.id AND f.status='completed'
          AND DATE(COALESCE(f.completed_at,f.created_at))>=DATE_SUB(CURRENT_DATE(),INTERVAL 7 DAY)
      )
      AND NOT EXISTS(
        SELECT 1 FROM customer_callbacks cb
        WHERE cb.client_id=c.id AND cb.status='completed'
          AND DATE(COALESCE(cb.completed_at,cb.created_at))>=DATE_SUB(CURRENT_DATE(),INTERVAL 7 DAY)
      )
      AND NOT EXISTS(
        SELECT 1 FROM inquiries i
        WHERE i.client_id=c.id AND i.status='completed'
          AND DATE(COALESCE(i.completed_at,i.updated_at,i.created_at))>=DATE_SUB(CURRENT_DATE(),INTERVAL 7 DAY)
      )
    ORDER BY DATE_FORMAT(c.birthday,'%m-%d')`);
  for (const row of birthdays) add(row,{
    type:'birthday',
    label:`Birthday follow-up not recorded (${new Date(row.birthday).toLocaleDateString('en-ZA',{day:'2-digit',month:'short'})})`,
    rank:50
  });

  const [unallocated] = await db.execute(`SELECT c.id client_id,c.client_name,c.cell_number,c.account_number
    FROM clients c
    WHERE c.is_active=1
      AND COALESCE(c.line_status,'active')<>'cancelled'
      AND NOT EXISTS(
        SELECT 1 FROM client_assignments ca
        WHERE ca.is_active=1 AND (
          ca.client_id=c.id OR (
            COALESCE(ca.account_number,'')<>''
            AND COALESCE(c.account_number,'')<>''
            AND ca.account_number=c.account_number AND ${cohortLineScope.fallbackGuard('ca')}
          )
        )
      )
    ORDER BY c.created_at ASC`);
  for (const row of unallocated) add(row,{
    type:'unallocated',
    label:'No staff member is allocated to this client',
    rank:60
  });

  const allIds=[...attention.keys()];
  if (allIds.length) {
    const marks=allIds.map(()=>'?').join(',');
    const [assigned]=await db.query(`SELECT c.id client_id,
        MAX(ca.assigned_staff_id) assigned_staff_id,
        MAX(COALESCE(NULLIF(s.full_name,''),s.email,'Unassigned')) staff_name
      FROM clients c
      LEFT JOIN client_assignments ca ON ca.is_active=1
        AND (ca.client_id=c.id OR (COALESCE(ca.account_number,'')<>'' AND ca.account_number=c.account_number AND ${cohortLineScope.fallbackGuard('ca')}))
      LEFT JOIN staff_users s ON s.id=ca.assigned_staff_id
      WHERE c.id IN (${marks})
      GROUP BY c.id`,allIds);
    for (const row of assigned) {
      const item=attention.get(Number(row.client_id));
      if (!item) continue;
      item.assigned_staff_id=Number(row.assigned_staff_id||0)||null;
      item.staff_name=row.staff_name || 'Unassigned';
    }
  }

  let rows=[...attention.values()];
  if (staff) rows=rows.filter(row=>Number(row.assigned_staff_id||0)===Number(staff.id));
  rows.sort((a,b)=>a.rank-b.rank || new Date(a.due_at||'2999-12-31')-new Date(b.due_at||'2999-12-31') || String(a.client_name).localeCompare(String(b.client_name)));

  const reasonCounts={};
  for (const row of rows) {
    for (const reason of row.reasons) reasonCounts[reason.type]=(reasonCounts[reason.type]||0)+1;
    row.detail=row.reasons.slice(0,3).map(reason=>reason.label).join(' · ') + (row.reasons.length>3?` · +${row.reasons.length-3} more`:'');
  }

  const total=rows.length;
  const visible=rows.slice(0,MAX_BATCH_TASKS);
  const person=staff ? ` for ${displayStaff(staff)}` : '';
  const text=total
    ? `I found ${total} client${total===1?'':'s'} that need attention${person} in the CRM. I checked overdue upgrades, follow-ups, callbacks, open inquiries, overdue customer tasks, recent birthdays without follow-up, and clients with no staff allocation.${total>MAX_BATCH_TASKS?` I am showing the first ${MAX_BATCH_TASKS}.`:''}`
    : `I checked the CRM and found no clients that currently match the attention rules${person}.`;

  return {
    intent:'client_attention',
    text,
    rows:visible.map(row=>({
      id:row.id,
      title:row.client_name || `Client #${row.id}`,
      detail:row.detail,
      meta:[shortStaffName(row.staff_name),row.cell_number].filter(Boolean).join(' · ')
    })),
    grouped:{
      'Overdue follow-ups':reasonCounts.follow_up||0,
      'Overdue callbacks':reasonCounts.callback||0,
      'Open inquiries':reasonCounts.inquiry||0,
      'Overdue customer tasks':reasonCounts.task||0,
      'Overdue upgrades':reasonCounts.upgrade||0,
      'Birthday follow-ups':reasonCounts.birthday||0,
      'Unallocated clients':reasonCounts.unallocated||0
    },
    actions:visible.length?['show_all','assign_work','create_tasks','open_agent']:['open_agent'],
    evidence:{
      summary:`Checked ${total} distinct clients requiring attention across client service and follow-up records.`,
      sources:['clients','client_assignments','customer_followups','customer_callbacks','inquiries','staff_tasks']
    },
    state:resultState('client_attention',visible,staff,{reasonCounts,total})
  };
}

async function queryClientDatabaseOverview() {
  const [[row]] = await db.execute(`SELECT
    (SELECT COUNT(*) FROM crm_master_customers
      WHERE run_id=(SELECT run_id FROM crm_master_active WHERE singleton=1)) master_groups,
    COUNT(DISTINCT CASE WHEN c.is_active=1
      AND COALESCE(c.line_status,'active')<>'cancelled' THEN c.id END) active_line_records,
    COUNT(DISTINCT CASE WHEN c.is_active=1
      AND COALESCE(c.line_status,'active')<>'cancelled'
      AND NOT EXISTS(
        SELECT 1 FROM client_assignments ca
        WHERE ca.is_active=1 AND (
          ca.client_id=c.id OR
          (COALESCE(ca.account_number,'')<>'' AND ca.account_number=c.account_number AND ${cohortLineScope.fallbackGuard('ca')})
        )
      ) THEN c.id END) unallocated_line_records,
    (SELECT COUNT(*) FROM crm_v_master_actionable_upgrades
      WHERE next_upgrade_date<CURRENT_DATE()) verified_overdue_upgrades,
    (SELECT COUNT(*) FROM crm_v_master_upgrade_holds
      WHERE next_upgrade_date<CURRENT_DATE()) overdue_upgrades_held
    FROM crm_v_master_clients c`);

  const master = Number(row?.master_groups || 0);
  const active = Number(row?.active_line_records || 0);
  const unallocated = Number(row?.unallocated_line_records || 0);
  const upgrades = Number(row?.verified_overdue_upgrades || 0);
  const held = Number(row?.overdue_upgrades_held || 0);
  return {
    intent:'client_database_overview',
    text:`The single Master Customer Register has ${master} customer/account-holder groups (not yet ${master} individually verified people), and ${active} active CRM customer/line records. ${unallocated} active records have no staff assignment. There are ${upgrades} overdue upgrade opportunities with a verified master line relationship; another ${held} upgrade records are held for verification. These are different measures, not separate customer lists.`,
    rows:[
      {id:'master',title:'Customer/account-holder groups',detail:String(master),meta:'master register'},
      {id:'active',title:'Active CRM customer/line records',detail:String(active),meta:'master-mapped CRM records'},
      {id:'unallocated',title:'Unallocated customer/line records',detail:String(unallocated),meta:'master + staff assignments'},
      {id:'upgrades',title:'Verified overdue upgrade lines',detail:String(upgrades),meta:'master actionable upgrades'},
      {id:'held',title:'Overdue upgrade records on hold',detail:String(held),meta:'master upgrade review'}
    ],
    actions:['open_agent'],
    suggestions:['Show me the unallocated clients','Which clients have overdue upgrades?','How many clients were followed up this month?'],
    evidence:{
      summary:'Read the one active master customer and service register; distinguished account groups, CRM line records and verified upgrade opportunities.',
      sources:['crm_master_customers','crm_v_master_clients','crm_v_master_actionable_upgrades','crm_v_master_upgrade_holds','client_assignments']
    },
    state:{selection:null}
  };
}

async function queryMyWorkOperating(userId) {
  const overview=await getMyWorkOverview({userId:Number(userId)});
  const delegated=overview.delegated||[];
  const customerItems=overview.customers?.items||[];
  const targetGoals=overview.targets?.goals||[];
  return {
    intent:'my_work',
    text:`Your CRM shows ${Number(overview.tasks?.active||0)} active task${Number(overview.tasks?.active||0)===1?'':'s'}, including ${Number(overview.tasks?.delegated||0)} delegated by management, ${Number(overview.tasks?.urgent||0)} urgent and ${Number(overview.tasks?.overdue||0)} overdue. ${Number(overview.customers?.total||0)} of your assigned clients need attention. You have ${targetGoals.length} target measure${targetGoals.length===1?'':'s'} configured.`,
    rows:[
      ...delegated.slice(0,12).map(item=>({
        id:item.id,title:item.title,
        detail:[item.overdue?'OVERDUE':String(item.priority||'normal').toUpperCase(),`From ${item.delegatedBy||'management'}`,item.clientName].filter(Boolean).join(' · '),
        meta:item.dueAt?`Due ${sqlDate(item.dueAt)}`:''
      })),
      ...customerItems.slice(0,8).map(item=>({
        id:item.id,title:item.name||'Customer',detail:(item.reasons||[]).join(' · '),meta:'Customer needs attention'
      }))
    ].slice(0,20),
    grouped:{
      'Delegated work':Number(overview.tasks?.delegated||0),
      'Active tasks':Number(overview.tasks?.active||0),
      'Urgent':Number(overview.tasks?.urgent||0),
      'Overdue':Number(overview.tasks?.overdue||0),
      'Customers needing attention':Number(overview.customers?.total||0)
    },
    actions:['open_agent'],
    evidence:{summary:'Read the same My Work service used by the CRM dashboard.',sources:['staff_tasks','client_assignments','clients','staff_target_goals']},
    state:{selection:null}
  };
}

async function queryTargetsOperating(message) {
  const staff=await resolveStaff(message);
  const centre=await getTargetCentre({staffId:staff?Number(staff.id):null});
  const people=centre.staff||[];
  const rows=[];
  for(const person of people){
    for(const goal of person.goals||[]){
      rows.push({
        id:goal.id,
        title:`${person.staffName} · ${goal.label}`,
        detail:`Actual ${goal.actual}${goal.target==null?'':` / Target ${goal.target}`}`,
        meta:goal.progress==null?(goal.source==='automatic'?'Automatic actual':'Target not set'):`${goal.progress}%`
      });
    }
  }
  const name=staff?displayStaff(staff):'the team';
  return {
    intent:'targets',
    text:rows.length
      ? `I checked the CRM Target Centre for ${name}. There are ${rows.length} active target measure${rows.length===1?'':'s'} for ${String(centre.monthKey||'').slice(0,7)}.`
      : `I checked the CRM Target Centre for ${name}, but there are no target measures configured for this month.`,
    rows:rows.slice(0,MAX_RESULTS),
    actions:['open_agent'],
    evidence:{summary:'Read the shared Target Centre used by My Work and management.',sources:['staff_target_goals','staff_target_weekly','audit_log']},
    state:{selection:null}
  };
}

async function queryOfficeScorecardOperating(message) {
  const q=lower(message);
  const range=/\btoday\b/.test(q)?'today':/\bthis\s+week|\bweek\b/.test(q)?'week':/\blast\s+month|previous\s+month/.test(q)?'last_month':'month';
  const scorecard=await getOfficeScorecard({rangeKey:range});
  const rows=(scorecard.rows||[]).map(row=>({
    id:row.staffId,
    title:row.staffName,
    detail:`Queries ${row.queriesHandled} · Upgrades ${row.upgradesUpdated} · New clients ${row.newClientsAdded} · Tasks completed ${row.tasksCompleted}`,
    meta:`O/S tasks ${row.outstandingTasks} · Overdue upgrades ${row.overdueUpgrades}`
  }));
  return {
    intent:'office_scorecard',
    text:`I checked the live Office Scorecard for ${scorecard.range?.label||'this period'}. It covers ${rows.length} active staff member${rows.length===1?'':'s'} and uses the same CRM figures as the owner dashboard.`,
    rows,actions:['open_agent'],
    evidence:{summary:'Read the shared Office Scorecard metrics from CRM activity.',sources:['inquiries','staff_tasks','staff_task_comments','audit_log','clients','client_assignments']},
    state:{selection:null}
  };
}

async function queryImportSummaryOperating(message) {
  const summary=await getMonthlyImportSummary({});
  const t=summary.totals||{};
  const rows=(summary.files||[]).map(file=>({
    id:file.id,title:file.name,
    detail:[file.type,file.source,`${file.validRows} valid`,`${file.exceptions} exceptions`].filter(Boolean).join(' · '),
    meta:`Processed by ${file.processedBy||'Unknown'}`
  }));
  return {
    intent:'import_summary',
    text:summary.available
      ? `For ${String(summary.monthKey||'').slice(0,7)}, the CRM import summary shows ${Number(t.imported||0)} imported rows: ${Number(t.upgrades||0)} upgrades and ${Number(t.newLines||0)} new lines. ${Number(t.exactMatches||0)} exact matches were found, ${Number(t.needsReview||0)} need review, and ${Number(t.incompleteClients||0)} applied new clients are incomplete.`
      : `I could not read the monthly import summary: ${summary.error||'import data unavailable'}.`,
    rows:rows.slice(0,MAX_RESULTS),
    grouped:{
      Imported:Number(t.imported||0),Upgrades:Number(t.upgrades||0),'New lines':Number(t.newLines||0),
      'Exact matches':Number(t.exactMatches||0),'Needs review':Number(t.needsReview||0),
      'Incomplete clients':Number(t.incompleteClients||0),Exceptions:Number(t.exceptions||0)
    },
    actions:['open_agent'],
    evidence:{summary:'Read the same Monthly Import Summary used by the owner My Work dashboard.',sources:['monthly_import_batches','monthly_import_rows','monthly_import_matches','monthly_import_actions']},
    state:{selection:null}
  };
}

async function queryDatabaseFirstFallback(message) {
  const q = lower(message);

  if (clientAttentionIntent(message)) {
    return queryClientAttention(message);
  }

  if (/\b(?:client|clients|customer|customers|account|accounts)\b/.test(q)) {
    return queryClientDatabaseOverview();
  }

  const staffMatch = await resolveStaffMatch(message,null);
  if (staffMatch.staff && !staffMatch.needsConfirmation) {
    return queryOfficeWork(`${message} ${staffMatch.staff.full_name || staffMatch.staff.username || staffMatch.staff.email}`);
  }

  const [[snapshot]] = await db.execute(`SELECT
      (SELECT COUNT(*) FROM staff_tasks WHERE status IN ${ACTIVE_TASK}) open_tasks,
      (SELECT COUNT(*) FROM inquiries WHERE status IN ${OPEN_INQUIRY}) open_inquiries,
      (SELECT COUNT(*) FROM customer_followups WHERE status='open') open_followups,
      (SELECT COUNT(*) FROM customer_callbacks WHERE status='scheduled') scheduled_callbacks,
      (SELECT COUNT(*) FROM clients WHERE is_active=1 AND COALESCE(line_status,'active')<>'cancelled') active_clients`);

  const facts = {
    openTasks:Number(snapshot?.open_tasks || 0),
    openInquiries:Number(snapshot?.open_inquiries || 0),
    openFollowups:Number(snapshot?.open_followups || 0),
    scheduledCallbacks:Number(snapshot?.scheduled_callbacks || 0),
    activeClients:Number(snapshot?.active_clients || 0)
  };

  return {
    intent:'database_clarification',
    text:`I checked the CRM before answering, but I cannot safely map that wording to one specific business question yet. The CRM currently shows ${facts.openTasks} open tasks, ${facts.openInquiries} open inquiries, ${facts.openFollowups} open follow-ups and ${facts.scheduledCallbacks} scheduled callbacks. Please tell me which records or person you want me to investigate.`,
    rows:[],
    actions:['open_agent'],
    suggestions:['What work has Gerda got left for today?','Show me unallocated clients','Which follow-ups are overdue?'],
    evidence:{
      summary:`Checked staff_tasks, inquiries, customer_followups, customer_callbacks and clients before asking for clarification.`,
      sources:['staff_tasks','inquiries','customer_followups','customer_callbacks','clients']
    },
    state:{selection:null}
  };
}

async function queryUpgrades(message) {
  const period = parsePeriod(message);
  const staff = await resolveStaff(message);
  const params = { start: period.startSql, end: period.endSql };
  let staffSql = '';
  if (staff) {
    params.staffId = Number(staff.id);
    staffSql = ' AND ca.assigned_staff_id=:staffId';
  }

  const [rows] = await db.execute(`SELECT DISTINCT c.id,c.id client_id,c.client_name,c.cell_number,c.account_number,c.package_name,
      c.next_upgrade_date,ca.assigned_staff_id,COALESCE(s.full_name,'Unassigned') staff_name,
      DATEDIFF(CURRENT_DATE(),DATE(c.next_upgrade_date)) days_overdue
    FROM crm_v_master_actionable_upgrades c
    LEFT JOIN client_assignments ca ON ca.is_active=1
      AND (ca.client_id=c.id OR (COALESCE(ca.account_number,'')<>'' AND ca.account_number=c.account_number AND ${cohortLineScope.fallbackGuard('ca')}))
    LEFT JOIN staff_users s ON s.id=ca.assigned_staff_id
    WHERE c.is_active=1
      AND COALESCE(c.line_status,'active')<>'cancelled'
      AND c.next_upgrade_date IS NOT NULL
      AND DATE(c.next_upgrade_date) BETWEEN :start AND :end
      AND DATE(c.next_upgrade_date)<=CURRENT_DATE()
      ${staffSql}
    ORDER BY c.next_upgrade_date ASC,c.client_name ASC
    LIMIT ${MAX_RESULTS}`, params);

  const older90 = rows.filter(row => Number(row.days_overdue || 0) > 90).length;
  const person = staff ? ` for ${displayStaff(staff)}` : '';
  const text = rows.length
    ? `I found ${rows.length} outstanding upgrade${rows.length === 1 ? '' : 's'}${person} in ${period.label}. ${older90 ? `${older90} are more than 90 days overdue.` : 'None are more than 90 days overdue.'}`
    : `I could not find any outstanding upgrades${person} in ${period.label}.`;

  return {
    intent:'upgrades',
    text,
    rows: rows.slice(0, MAX_BATCH_TASKS).map(row => ({
      id:row.id,
      title:row.client_name || 'Customer',
      detail:[row.package_name,row.cell_number,shortStaffName(row.staff_name)].filter(Boolean).join(' · '),
      meta:row.next_upgrade_date ? `Due ${sqlDate(row.next_upgrade_date)}` : ''
    })),
    actions: rows.length ? ['show_all','assign_work','create_tasks','open_agent'] : ['open_agent'],
    state: resultState('upgrade', rows, staff, { period })
  };
}

async function queryBirthdays(message) {
  const period = parsePeriod(message);
  const staff = await resolveStaff(message);
  const params = { start: period.startSql, end: period.endSql };
  let staffSql = '';
  if (staff) {
    params.staffId = Number(staff.id);
    staffSql = ' AND ca.assigned_staff_id=:staffId';
  }

  const years = [];
  for (let y = period.start.getFullYear(); y <= period.end.getFullYear(); y += 1) years.push(y);
  const all = [];

  for (const year of years) {
    const occurrence = `STR_TO_DATE(CONCAT(${Number(year)},'-',DATE_FORMAT(c.birthday,'%m-%d')),'%Y-%m-%d')`;
    const [rows] = await db.execute(`SELECT DISTINCT c.id,c.id client_id,c.client_name,c.cell_number,c.account_number,
        ca.assigned_staff_id,COALESCE(s.full_name,'Unassigned') staff_name,${occurrence} birthday_occurrence,
        CASE WHEN
          EXISTS(SELECT 1 FROM inquiries i
            WHERE (i.client_id=c.id OR (COALESCE(i.cell_number,'')<>'' AND i.cell_number=c.cell_number))
              AND DATE(COALESCE(i.completed_at,i.updated_at,i.created_at))
                BETWEEN ${occurrence} AND DATE_ADD(${occurrence},INTERVAL 7 DAY))
          OR EXISTS(SELECT 1 FROM customer_followups f
            WHERE f.client_id=c.id AND f.status='completed'
              AND DATE(COALESCE(f.completed_at,f.created_at))
                BETWEEN ${occurrence} AND DATE_ADD(${occurrence},INTERVAL 7 DAY))
          OR EXISTS(SELECT 1 FROM agent_responsibility_checks r
            WHERE r.staff_id=ca.assigned_staff_id AND r.source_type='birthday'
              AND r.source_key=CONCAT('client:',c.id) AND r.status='completed'
              AND r.work_date BETWEEN ${occurrence} AND DATE_ADD(${occurrence},INTERVAL 7 DAY))
          THEN 1 ELSE 0 END followed_up
      FROM clients c
      LEFT JOIN client_assignments ca ON ca.is_active=1
        AND (ca.client_id=c.id OR (COALESCE(ca.account_number,'')<>'' AND ca.account_number=c.account_number AND ${cohortLineScope.fallbackGuard('ca')}))
      LEFT JOIN staff_users s ON s.id=ca.assigned_staff_id
      WHERE c.is_active=1 AND c.birthday IS NOT NULL
        AND ${occurrence} BETWEEN :start AND :end
        ${staffSql}
      ORDER BY birthday_occurrence,c.client_name
      LIMIT ${MAX_RESULTS}`, params);
    all.push(...rows);
  }

  const q = lower(message);
  const unresolvedOnly = /not\s+(?:been\s+)?followed|not\s+followed|hasn'?t\s+been\s+followed|outstanding|missed/.test(q);
  const selected = unresolvedOnly ? all.filter(row => !Number(row.followed_up)) : all;
  const notDone = all.filter(row => !Number(row.followed_up));
  const person = staff ? ` for ${displayStaff(staff)}` : '';

  let text;
  if (unresolvedOnly) {
    text = selected.length
      ? `I found ${selected.length} birthday follow-up${selected.length === 1 ? '' : 's'} still outstanding${person} in ${period.label}.`
      : `I could not find any birthday follow-ups still outstanding${person} in ${period.label}.`;
  } else {
    text = `There were ${all.length} customer birthdays${person} in ${period.label}. ${all.length - notDone.length} show follow-up evidence and ${notDone.length} still need attention.`;
  }

  const grouped = {};
  for (const row of notDone) { const name=shortStaffName(row.staff_name || 'Unassigned'); grouped[name]=(grouped[name]||0)+1; }
  const rowsForUi = selected.slice(0, 20).map(row => ({
    id:row.id,
    title:row.client_name || 'Customer',
    detail:[shortStaffName(row.staff_name),row.cell_number,Number(row.followed_up) ? 'Followed up' : 'Not followed up'].filter(Boolean).join(' · '),
    meta:sqlDate(row.birthday_occurrence)
  }));

  return {
    intent:'birthdays',
    text,
    rows:selected.slice(0,MAX_BATCH_TASKS).map(row => ({
      id:row.id,
      title:row.client_name || 'Customer',
      detail:[shortStaffName(row.staff_name),row.cell_number,Number(row.followed_up) ? 'Followed up' : 'Not followed up'].filter(Boolean).join(' · '),
      meta:sqlDate(row.birthday_occurrence)
    })),
    grouped,
    actions:selected.length ? ['show_all','assign_work','create_tasks','open_agent'] : ['open_agent'],
    state:resultState('birthday', selected, staff, { period })
  };
}

async function queryTasks(message) {
  const period = parsePeriod(message);
  const staff = await resolveStaff(message);
  const q = lower(message);
  const params = { start: period.startSql, end: period.endSql };
  let staffSql = '';
  if (staff) {
    params.staffId = Number(staff.id);
    staffSql = ' AND t.assigned_to=:staffId';
  }
  let condition = `t.status IN ${ACTIVE_TASK}`;
  if (/completed|done|finished/.test(q) && !/not\s+completed|not\s+done|unfinished|outstanding/.test(q)) {
    condition = "t.status='completed'";
  }
  if (/overdue|late|missed/.test(q)) condition += ' AND t.due_at IS NOT NULL AND t.due_at<NOW()';

  const [rows] = await db.execute(`SELECT t.id,t.title,t.message detail,t.priority,t.status,t.due_at,t.created_at,t.completed_at,
      t.assigned_to,COALESCE(s.full_name,'Unknown') staff_name
    FROM staff_tasks t
    LEFT JOIN staff_users s ON s.id=t.assigned_to
    WHERE ${condition}
      AND DATE(COALESCE(t.due_at,t.created_at)) BETWEEN :start AND :end
      ${staffSql}
    ORDER BY t.due_at IS NULL,t.due_at,t.created_at DESC
    LIMIT ${MAX_RESULTS}`, params);

  const person = staff ? ` for ${displayStaff(staff)}` : '';
  const text = rows.length
    ? `I found ${rows.length} matching task${rows.length === 1 ? '' : 's'}${person} in ${period.label}.`
    : `I could not find matching tasks${person} in ${period.label}.`;

  return {
    intent:'tasks',
    text,
    rows:rows.slice(0,20).map(row => ({
      id:row.id,title:row.title,detail:[shortStaffName(row.staff_name),row.priority,row.status].filter(Boolean).join(' · '),
      meta:row.due_at ? `Due ${sqlDate(row.due_at)}` : ''
    })),
    actions:['open_agent'],
    state:resultState('task', rows, staff, { period })
  };
}

async function queryClientFollowupActivity(message) {
  const period = parsePeriod(message);
  const staff = await resolveStaff(message);
  const q = lower(message);
  const params = { start: period.startSql, end: period.endSql };
  let staffSql = '';
  if (staff) {
    params.staffId = Number(staff.id);
    staffSql = ' AND ca.assigned_staff_id=:staffId';
  }

  const evidence = `(
    EXISTS(SELECT 1 FROM customer_followups f
      WHERE f.client_id=c.id AND f.status='completed'
        AND DATE(COALESCE(f.completed_at,f.created_at)) BETWEEN :start AND :end)
    OR EXISTS(SELECT 1 FROM customer_callbacks cb
      WHERE cb.client_id=c.id AND cb.status='completed'
        AND DATE(COALESCE(cb.completed_at,cb.created_at)) BETWEEN :start AND :end)
    OR EXISTS(SELECT 1 FROM inquiries i
      WHERE i.client_id=c.id AND i.status='completed'
        AND DATE(COALESCE(i.completed_at,i.updated_at,i.created_at)) BETWEEN :start AND :end)
  )`;

  const baseFrom = `FROM clients c
    JOIN client_assignments ca ON ca.is_active=1
      AND (ca.client_id=c.id OR (COALESCE(ca.account_number,'')<>'' AND ca.account_number=c.account_number AND ${cohortLineScope.fallbackGuard('ca')}))
    LEFT JOIN staff_users s ON s.id=ca.assigned_staff_id
    WHERE c.is_active=1
      AND COALESCE(c.line_status,'active')<>'cancelled'
      ${staffSql}`;

  const [[totalRow]] = await db.execute(`SELECT COUNT(DISTINCT c.id) total_clients ${baseFrom}`, params);
  const [[followedRow]] = await db.execute(`SELECT COUNT(DISTINCT c.id) followed_clients ${baseFrom} AND ${evidence}`, params);

  const totalClients = Number(totalRow?.total_clients || 0);
  const followedClients = Number(followedRow?.followed_clients || 0);
  const notFollowedClients = Math.max(0, totalClients - followedClients);
  const wantsMissing = /not\s+(?:been\s+)?follow(?:ed)?[- ]?up|hasn'?t\s+(?:been\s+)?follow(?:ed)?[- ]?up|not\s+contact(?:ed)?|uncontacted|without\s+(?:a\s+)?follow[- ]?up/.test(q);
  const condition = wantsMissing ? `NOT ${evidence}` : evidence;

  const [rows] = await db.execute(`SELECT c.id,c.id client_id,c.client_name,c.cell_number,
      MAX(ca.assigned_staff_id) assigned_staff_id,
      MAX(COALESCE(NULLIF(s.full_name,''),s.email,'Unassigned')) staff_name
    ${baseFrom}
      AND ${condition}
    GROUP BY c.id,c.client_name,c.cell_number
    ORDER BY c.client_name
    LIMIT ${MAX_RESULTS}`, params);

  let grouped = null;
  if (!staff) {
    const [groupRows] = await db.execute(`SELECT COALESCE(NULLIF(s.full_name,''),s.email,'Unassigned') staff_name,
        COUNT(DISTINCT c.id) item_count
      ${baseFrom}
        AND ${condition}
      GROUP BY ca.assigned_staff_id,COALESCE(NULLIF(s.full_name,''),s.email,'Unassigned')
      ORDER BY item_count DESC,staff_name`, params);
    grouped = Object.fromEntries(groupRows.map(row => [shortStaffName(row.staff_name), Number(row.item_count || 0)]));
  }

  const person = staff ? `${displayStaff(staff)}'s` : 'the office';
  const selectedCount = wantsMissing ? notFollowedClients : followedClients;
  const text = wantsMissing
    ? `${selectedCount} of ${totalClients} active assigned client${totalClients===1?'':'s'} for ${person} have no completed follow-up evidence in ${period.label}. ${followedClients} do show completed follow-up evidence.`
    : `${followedClients} of ${totalClients} active assigned client${totalClients===1?'':'s'} for ${person} show completed follow-up evidence in ${period.label}. ${notFollowedClients} do not.`;

  return {
    intent:'client_followup_activity',
    text,
    rows:rows.slice(0,20).map(row => ({
      id:row.id,
      title:row.client_name || 'Customer',
      detail:[shortStaffName(row.staff_name),row.cell_number,wantsMissing?'No completed follow-up':'Followed up'].filter(Boolean).join(' · '),
      meta:period.label
    })),
    grouped,
    actions:rows.length
      ? (wantsMissing ? ['show_all','create_tasks','open_agent'] : ['show_all','open_agent'])
      : ['open_agent'],
    state:resultState('client_followup_activity', rows.map(row => ({
      ...row,
      title:row.client_name || 'Customer',
      detail:wantsMissing ? 'No completed follow-up evidence' : 'Completed follow-up evidence'
    })), staff, { period, wantsMissing, totalClients, followedClients, notFollowedClients })
  };
}

async function queryFollowups(message) {
  const period = parsePeriod(message);
  const staff = await resolveStaff(message);
  const q = lower(message);
  const params = { start: period.startSql, end: period.endSql };
  let staffFollow = '', staffInquiry = '';
  if (staff) {
    params.staffId = Number(staff.id);
    staffFollow = ' AND x.assigned_to=:staffId';
    staffInquiry = ' AND COALESCE(i.assigned_staff_id,i.staff_id)=:staffId';
  }
  const unresolved = /not\s+(?:been\s+)?completed|not\s+done|outstanding|overdue|late|missed|open/.test(q);
  const followStatus = unresolved ? "AND x.status<>'completed'" : '';
  const inquiryStatus = unresolved ? `AND i.status IN ${OPEN_INQUIRY}` : '';

  const [followRows] = await db.execute(`SELECT x.id,x.client_id,x.customer_name,x.contact_number,x.reason,x.notes,
      x.scheduled_at,x.status,x.assigned_to,COALESCE(s.full_name,'Unassigned') staff_name,'follow_up' source_type
    FROM customer_followups x LEFT JOIN staff_users s ON s.id=x.assigned_to
    WHERE DATE(x.scheduled_at) BETWEEN :start AND :end ${followStatus} ${staffFollow}
    ORDER BY x.scheduled_at LIMIT ${MAX_RESULTS}`, params);

  const [callbackRows] = await db.execute(`SELECT x.id,x.client_id,x.customer_name,x.contact_number,x.reason,x.notes,
      x.scheduled_at,x.status,x.assigned_to,COALESCE(s.full_name,'Unassigned') staff_name,'callback' source_type
    FROM customer_callbacks x LEFT JOIN staff_users s ON s.id=x.assigned_to
    WHERE DATE(x.scheduled_at) BETWEEN :start AND :end ${unresolved ? "AND x.status<>'completed'" : ''} ${staffFollow}
    ORDER BY x.scheduled_at LIMIT ${MAX_RESULTS}`, params);

  const [inquiryRows] = await db.execute(`SELECT i.id,i.client_id,i.client_name customer_name,i.cell_number contact_number,
      i.query_text reason,i.action_taken notes,i.follow_up_at scheduled_at,i.status,
      COALESCE(i.assigned_staff_id,i.staff_id) assigned_to,COALESCE(s.full_name,'Unassigned') staff_name,'inquiry' source_type
    FROM inquiries i LEFT JOIN staff_users s ON s.id=COALESCE(i.assigned_staff_id,i.staff_id)
    WHERE i.follow_up_at IS NOT NULL AND DATE(i.follow_up_at) BETWEEN :start AND :end
      ${inquiryStatus} ${staffInquiry}
    ORDER BY i.follow_up_at LIMIT ${MAX_RESULTS}`, params);

  const rows = [...followRows,...callbackRows,...inquiryRows]
    .sort((a,b) => new Date(a.scheduled_at || 0) - new Date(b.scheduled_at || 0))
    .slice(0,MAX_RESULTS);
  const person = staff ? ` for ${displayStaff(staff)}` : '';
  return {
    intent:'followups',
    text: rows.length
      ? `I found ${rows.length} matching follow-up/callback item${rows.length === 1 ? '' : 's'}${person} in ${period.label}.`
      : `I could not find matching follow-ups or callbacks${person} in ${period.label}.`,
    rows:rows.slice(0,20).map(row=>({
      id:row.id,title:row.customer_name || 'Customer follow-up',
      detail:[row.source_type.replace('_',' '),shortStaffName(row.staff_name),row.reason].filter(Boolean).join(' · '),
      meta:row.scheduled_at ? sqlDateTime(row.scheduled_at) : ''
    })),
    actions:rows.length ? ['show_all','create_tasks','open_agent'] : ['open_agent'],
    state:resultState('followup', rows.map(row=>({...row,title:row.customer_name || 'Customer follow-up',detail:row.reason || row.notes || ''})), staff, { period })
  };
}

async function queryDeals(message) {
  const period = parsePeriod(message);
  const staff = await resolveStaff(message);
  const params = { start: period.startSql, end: period.endSql };
  let staffSql = '';
  if (staff) {
    params.staffId = Number(staff.id);
    staffSql = ` AND EXISTS(SELECT 1 FROM client_assignments ca
      WHERE ca.is_active=1 AND ca.assigned_staff_id=:staffId
        AND (ca.client_id=c.id OR (COALESCE(ca.account_number,'')<>'' AND ca.account_number=c.account_number AND ${cohortLineScope.fallbackGuard('ca')})))`;
  }
  const q = lower(message);
  let statusSql = '';
  if (/not\s+completed|not\s+closed|outstanding|open|active/.test(q)) {
    statusSql = " AND COALESCE(c.lead_status,'new') NOT IN ('won','converted','closed','lost')";
  }
  const [rows] = await db.execute(`SELECT c.id,c.id client_id,c.client_name,c.cell_number,c.account_number,c.lead_status,c.lead_source,
      c.created_at,c.updated_at,
      (SELECT COALESCE(s.full_name,'Unassigned') FROM client_assignments ca
       LEFT JOIN staff_users s ON s.id=ca.assigned_staff_id
       WHERE ca.is_active=1 AND (ca.client_id=c.id OR (COALESCE(ca.account_number,'')<>'' AND ca.account_number=c.account_number AND ${cohortLineScope.fallbackGuard('ca')}))
       ORDER BY ca.id DESC LIMIT 1) staff_name
    FROM clients c
    WHERE c.is_active=1 AND c.lifecycle_status='prospect'
      AND DATE(c.created_at) BETWEEN :start AND :end
      ${statusSql}${staffSql}
    ORDER BY c.updated_at DESC,c.created_at DESC
    LIMIT ${MAX_RESULTS}`, params);

  const person = staff ? ` for ${displayStaff(staff)}` : '';
  return {
    intent:'deals',
    text: rows.length
      ? `I found ${rows.length} CRM deal/prospect${rows.length === 1 ? '' : 's'}${person} in ${period.label}.`
      : `I could not find matching CRM deals/prospects${person} in ${period.label}.`,
    rows:rows.slice(0,MAX_BATCH_TASKS).map(row=>({
      id:row.id,title:row.client_name || 'Prospect',
      detail:[shortStaffName(row.staff_name),row.lead_status,row.lead_source,row.cell_number].filter(Boolean).join(' · '),
      meta:sqlDate(row.created_at)
    })),
    actions:rows.length ? ['show_all','assign_work','create_tasks','open_agent'] : ['open_agent'],
    state:resultState('deal', rows.map(row=>({...row,title:row.client_name || 'Prospect',detail:[row.lead_status,row.lead_source].filter(Boolean).join(' · ')})), staff, { period })
  };
}

async function queryDispatchStatus(message,userId) {
  if (!userId) return {intent:'dispatch_status',text:'I need the signed-in owner context to check sent work.',rows:[],actions:[],state:{selection:null}};
  const q=lower(message);
  const days=/\byesterday\b/.test(q)?2:/\btoday\b/.test(q)?1:/\bmonth\b/.test(q)?30:7;
  let rows=await recentDispatchStatus({createdBy:userId,days,limit:50});
  let label=`the last ${days} day${days===1?'':'s'}`;
  if(/\byesterday\b/.test(q)){
    const yesterday=new Date();yesterday.setDate(yesterday.getDate()-1);
    const y=sqlDate(yesterday);
    rows=rows.filter(row=>sqlDate(row.createdAt)===y);
    label='yesterday';
  }
  if(/\btoday\b/.test(q)){
    const y=sqlDate(new Date());
    rows=rows.filter(row=>sqlDate(row.createdAt)===y);
    label='today';
  }
  if(/hasn'?t\s+(?:replied|responded)|has not\s+(?:replied|responded)|not\s+(?:replied|responded)/.test(q)){
    rows=rows.filter(row=>row.requireReply&&!row.completedAt);
  }else if(/\boverdue\b/.test(q)){
    rows=rows.filter(row=>row.overdue);
  }else if(/\b(?:opened|seen)\b/.test(q)){
    rows=rows.filter(row=>row.seenAt);
  }else if(/\b(?:complete|completed|replied|responded)\b/.test(q)){
    rows=rows.filter(row=>row.completedAt);
  }
  return {
    intent:'dispatch_status',
    text:rows.length
      ? `I found ${rows.length} matching Cudo work dispatch${rows.length===1?'':'es'} from ${label}.`
      : `I found no matching Cudo work dispatches from ${label}.`,
    rows:rows.slice(0,20).map(row=>({
      id:row.id,
      title:row.subject,
      detail:[shortStaffName(row.staffName),row.status,row.seenAt?'opened':'not opened',row.completedAt?'completed/replied':'awaiting completion/reply'].join(' · '),
      meta:row.overdue?'Overdue':row.dueAt?`Due ${String(row.dueAt).slice(0,16).replace('T',' ')}`:`${row.attachmentCount} attachment${row.attachmentCount===1?'':'s'}`
    })),
    evidence:{summary:'Checked Cudo work_dispatches against the normal staff_tasks seen/completed workflow.',sources:['work_dispatches','staff_tasks','staff_task_attachments']},
    actions:['open_agent'],
    state:{selection:null}
  };
}

async function queryOfficeWork(message) {
  const staff = await resolveStaff(message);
  if (!staff) {
    return {
      intent:'office_work',
      text:'Tell me which staff member you mean. I will check their tasks, follow-ups, callbacks, inquiries, birthdays, upgrades and management instructions together.',
      rows:[],
      actions:[],
      state:{selection:null}
    };
  }

  const daily = await buildDailyResponsibilities(Number(staff.id));
  const openItems = (daily.items || []).filter(item => !['completed','awaiting_approval'].includes(String(item.status || '')));
  const typeCounts = {};
  for (const item of openItems) {
    const key = String(item.sourceType || 'work').replace(/_/g,' ');
    typeCounts[key]=(typeCounts[key]||0)+1;
  }
  const breakdown = Object.entries(typeCounts)
    .sort((a,b)=>b[1]-a[1])
    .map(([key,count])=>`${count} ${key}`)
    .join(', ');

  const name = displayStaff(staff);
  const overdue = openItems.filter(item => item.status === 'overdue').length;
  const outstanding = openItems.filter(item => item.status === 'outstanding').length;
  const text = openItems.length
    ? `${name} has ${openItems.length} item${openItems.length===1?'':'s'} still open for today: ${overdue} overdue and ${outstanding} outstanding.${breakdown ? ` Breakdown: ${breakdown}.` : ''}`
    : `${name} has no outstanding or overdue work showing for today across tasks, follow-ups, callbacks, inquiries, birthdays, upgrades and management instructions.`;

  const rows = openItems.slice(0,MAX_RESULTS).map((item,index)=>({
    id:index+1,
    title:item.title || 'Work item',
    detail:[String(item.sourceType || 'work').replace(/_/g,' '),item.status,item.detail].filter(Boolean).join(' · '),
    due_at:item.dueAt || null,
    assigned_staff_id:Number(staff.id),
    staff_name:name,
    source_type:item.sourceType || 'work'
  }));

  return {
    intent:'office_work',
    text,
    rows:rows.slice(0,20).map(row=>({
      id:row.id,
      title:row.title,
      detail:row.detail,
      meta:row.due_at ? `Due ${sqlDateTime(row.due_at) || sqlDate(row.due_at) || ''}` : ''
    })),
    grouped:typeCounts,
    actions:['open_agent'],
    state:resultState('office_work',rows,staff,{dailySummary:daily.summary || null})
  };
}

async function queryStaffActivity(message) {
  const period = parsePeriod(message);
  const staff = await resolveStaff(message);
  const params = { start: period.startSql, end: period.endSql };
  let staffSql = '';
  if (staff) {
    params.staffId = Number(staff.id);
    staffSql = ' AND su.id=:staffId';
  }
  const [rows] = await db.execute(`SELECT su.id,su.full_name,su.email,
      (SELECT COUNT(*) FROM inquiries i WHERE COALESCE(i.assigned_staff_id,i.staff_id)=su.id AND DATE(i.created_at) BETWEEN :start AND :end) inquiries,
      (SELECT COUNT(*) FROM staff_tasks t WHERE t.assigned_to=su.id AND DATE(t.created_at) BETWEEN :start AND :end) tasks_received,
      (SELECT COUNT(*) FROM staff_tasks t WHERE t.assigned_to=su.id AND t.completed_at IS NOT NULL AND DATE(t.completed_at) BETWEEN :start AND :end) tasks_completed,
      (SELECT COUNT(*) FROM staff_tasks t WHERE t.assigned_to=su.id AND t.status IN ${ACTIVE_TASK} AND t.due_at<NOW()) overdue_tasks,
      (SELECT COUNT(*) FROM audit_log a WHERE a.staff_id=su.id AND DATE(a.created_at) BETWEEN :start AND :end) audited_actions
    FROM staff_users su
    WHERE su.is_active=1 ${staffSql}
    ORDER BY su.full_name`, params);

  const text = staff
    ? `Here is ${displayStaff(staff)}'s CRM activity for ${period.label}.`
    : `Here is the staff activity summary for ${period.label}.`;
  return {
    intent:'staff',
    text,
    rows:rows.slice(0,20).map(row=>({
      id:row.id,title:shortStaffName(row.full_name || row.email),
      detail:`${Number(row.tasks_completed||0)} tasks completed · ${Number(row.overdue_tasks||0)} overdue · ${Number(row.inquiries||0)} inquiries`,
      meta:`${Number(row.audited_actions||0)} audited actions`
    })),
    actions:['open_agent'],
    state:{ selection:null }
  };
}

async function queryCurrentCustomer(context) {
  const route = clean(context && context.route, 500);
  const clientMatch = route.match(/\/customers\/(\d+)/);
  const clientId = clientMatch ? Number(clientMatch[1]) : Number(context && context.clientId || 0);
  if (!clientId) {
    return {
      intent:'context',
      text:'I can use the customer currently open on screen when that screen exposes a customer ID. Open a customer record and ask me again.',
      rows:[],
      actions:['open_agent'],
      state:{selection:null}
    };
  }

  const [[client]] = await db.execute(`SELECT id,client_name,cell_number,account_number,package_name,next_upgrade_date,birthday,line_status,lifecycle_status
    FROM clients WHERE id=:id LIMIT 1`,{id:clientId});
  if (!client) return {intent:'context',text:'I could not find that customer record.',rows:[],actions:['open_agent'],state:{selection:null}};

  const [open] = await db.execute(`SELECT id,query_text title,status,follow_up_at due_at
    FROM inquiries WHERE client_id=:id AND status IN ${OPEN_INQUIRY}
    ORDER BY follow_up_at IS NULL,follow_up_at,created_at DESC LIMIT 20`,{id:clientId});
  const [tasks] = await db.execute(`SELECT id,title,status,due_at FROM staff_tasks
    WHERE related_client_id=:id AND status IN ${ACTIVE_TASK}
    ORDER BY due_at IS NULL,due_at LIMIT 20`,{id:clientId});

  const upgradeDue = client.next_upgrade_date && new Date(client.next_upgrade_date).getTime() <= Date.now();
  const text = `${client.client_name || 'This customer'} has ${open.length} open inquiry/follow-up item${open.length===1?'':'s'} and ${tasks.length} open task${tasks.length===1?'':'s'}.${upgradeDue ? ' The upgrade date is also due or overdue.' : ''}`;
  const rows = [
    ...open.map(row=>({id:row.id,title:row.title || 'Inquiry',detail:row.status,meta:row.due_at?sqlDateTime(row.due_at):''})),
    ...tasks.map(row=>({id:row.id,title:row.title,detail:row.status,meta:row.due_at?sqlDateTime(row.due_at):''}))
  ].slice(0,20);
  return {intent:'context',text,rows,actions:['open_agent'],state:{selection:null}};
}

function dispatchIntent(message, attachmentIds = []) {
  const q = lower(message);
  const hasAttachments = Array.isArray(attachmentIds) && attachmentIds.length > 0;
  const sendVerb = /\b(?:send|forward|share|email|e-mail|mail|whats\s*app|whatsapp)\b/.test(q);
  if (!sendVerb) return false;
  if (hasAttachments) return true;
  if (/\b(?:email|e-mail|mail|whats\s*app|whatsapp)\b/.test(q) && q.split(/\s+/).length >= 3) return true;
  return /\b(?:all|these|those|them|work|items?|files?|documents?|outstanding|results?)\b/.test(q);
}

function actionIntent(message) {
  const q = lower(message);
  return /(assign|give|create|make).{0,30}(task|tasks|these|those|them)|(?:task|tasks).{0,30}(assign|give|create|make)/.test(q);
}

async function prepareDispatchAction(message, state, {userId,attachmentIds=[]}={}) {
  const selection = state && state.selection;
  const items = selection && Array.isArray(selection.items) ? selection.items.slice(0,MAX_BATCH_TASKS) : [];
  const files = await listFilesForUser(attachmentIds,userId);
  const q = lower(message);
  const textOnlyDispatch = !items.length && !files.length
    && /\b(?:send|forward|email|e-mail|mail|whats\s*app|whatsapp)\b/.test(q)
    && q.split(/\s+/).filter(Boolean).length >= 4;
  if (!items.length && !files.length && !textOnlyDispatch) {
    return {
      intent:'dispatch',
      text:'I do not have work, a message or an attachment to send yet. Find the work first, attach a file, or tell me the message and staff member.',
      rows:[],actions:[],state:state || {selection:null}
    };
  }

  const draft = state?.dispatchDraft || {};
  const fallbackId = Number(draft.recipientId || selection?.staffId || 0) || null;
  const match = await resolveStaffMatch(message,fallbackId);
  if (!match.staff) {
    return {
      intent:'dispatch',
      text:'Tell me which staff member should receive this.',
      rows:[],actions:[],
      state:{...(state||{}),dispatchDraft:{...draft,recipientId:null,attachmentIds:files.map(file=>file.id)}}
    };
  }
  if (match.needsConfirmation) {
    const name = match.staff.full_name || match.staff.username || match.staff.email;
    const displayName = shortStaffName(name);
    return {
      intent:'staff_confirmation',
      text:`I think that recipient is ${displayName}. Type “yes, send to ${displayName}” or type the correct staff name before I prepare the dispatch.`,
      rows:[],actions:[],
      suggestions:[`Yes, send to ${displayName}`],
      state:{...(state||{}),pendingStaff:{
        staffId:Number(match.staff.id),staffName:name,originalMessage:message,confidence:match.confidence
      },dispatchDraft:{...draft,recipientId:Number(match.staff.id),attachmentIds:files.map(file=>file.id)}}
    };
  }

  const staff = match.staff;
  const requireReply = /\b(?:reply|respond|response|answer|feedback)\b/.test(q) || Boolean(draft.requireReply);
  const requireCompletion = Boolean(items.length) || /\b(?:complete|finish|done|action|outstanding\s+work)\b/.test(q) || Boolean(draft.requireCompletion);
  const dueAt = parseDueAt(message) || draft.dueAt || null;
  if ((requireReply || requireCompletion) && !dueAt) {
    const name = staff.full_name || staff.username || staff.email;
    const displayName = shortStaffName(name);
    return {
      intent:'dispatch',
      text:`I have ${items.length ? `${items.length} work item${items.length===1?'':'s'}` : 'the file'} for ${displayName}${files.length ? ` with ${files.length} attachment${files.length===1?'':'s'}` : ''}. Because a reply/completion is required, tell me the deadline, for example “Friday 15:00”.`,
      rows:items.slice(0,10).map((item,index)=>({id:index+1,title:item.title,detail:item.detail||'',meta:item.dueAt?`Source due ${String(item.dueAt).slice(0,10)}`:''})),
      attachments:files,
      actions:[],
      state:{...(state||{}),dispatchDraft:{
        recipientId:Number(staff.id),recipientName:staff.full_name||staff.username||staff.email,
        attachmentIds:files.map(file=>file.id),requireReply,requireCompletion,dueAt:null,
        channel:draft.channel || (/\b(?:email|e-mail|mail)\b/.test(q)?'email':/\bwhats\s*app\b|\bwhatsapp\b/.test(q)?'whatsapp':'internal'),
        senderKey:draft.senderKey || (/\b(?:second|secondary)\s+mailbox\b|\bfrom\s+(?:the\s+)?(?:second|secondary)\b/.test(q)?'secondary':'primary'),
        priority:draft.priority || (/\burgent\b/.test(q)?'urgent':/\bhigh\s+priority\b|\bimportant\b/.test(q)?'high':'normal'),
        instruction:draft.instruction || clean(message,2000)
      }}
    };
  }

  let channel=draft.channel || 'internal';
  if (/\b(?:email|e-mail|mail)\b/.test(q)) channel='email';
  else if (/\bwhats\s*app\b|\bwhatsapp\b/.test(q)) channel='whatsapp';
  else if (/\binternal\b|\btalk2me\b/.test(q)) channel='internal';
  let senderKey=draft.senderKey || 'primary';
  if (/\b(?:second|secondary)\s+mailbox\b|\bfrom\s+(?:the\s+)?(?:second|secondary)\b/.test(q)) senderKey='secondary';
  if (/\bprimary\s+mailbox\b|\bfrom\s+(?:the\s+)?primary\b/.test(q)) senderKey='primary';
  const availability=channelAvailability(channel,{senderKey});
  const priority=draft.priority || (/\burgent\b/.test(q)?'urgent':/\bhigh\s+priority\b|\bimportant\b/.test(q)?'high':'normal');
  const instruction=draft.instruction || clean(message,2000);
  const subject=items.length
    ? `Cudo work dispatch · ${items.length} item${items.length===1?'':'s'}`
    : files.length
      ? `Cudo file dispatch · ${files[0]?.name || 'message'}`
      : 'Cudo staff message';

  const name=staff.full_name||staff.username||staff.email;
  const displayName=shortStaffName(name);
  const recipientContact=channel==='email'
    ? (staff.email || 'no email')
    : channel==='whatsapp'
      ? (staff.contact_number || 'no mobile number')
      : 'Talk2Me inbox';
  const senderText=channel==='email'
    ? ` from ${availability.senderAddress || (senderKey==='secondary'?'the secondary Talk2Me mailbox':'gerda@talk-online.co.za')}`
    : channel==='whatsapp'
      ? ` from Gerda (${availability.senderNumber || '+27829222877'})`
      : '';
  const channelText=channel==='internal'?'Talk2Me':channel==='whatsapp'?'WhatsApp':'email';
  const deadlineText=dueAt?` due ${String(dueAt).slice(0,16).replace(' ',' at ')}`:'';
  const payloadLabel=items.length
    ? `${items.length} work item${items.length===1?'':'s'}`
    : files.length
      ? (files.length===1?'this file':`${files.length} files`)
      : 'this message';
  const previewText = availability.available
    ? `Ready to send ${payloadLabel} to ${displayName} (${recipientContact}) through ${channelText}${senderText}${files.length ? ` with ${files.length} attachment${files.length===1?'':'s'}` : ''}${deadlineText}. ${requireReply?'A reply is required. ':''}${requireCompletion?'Completion will be monitored. ':''}Nothing will be sent until you confirm.`
    : `I prepared ${payloadLabel} for ${displayName} (${recipientContact}) by ${channelText}${senderText}, but that external channel is not ready: ${availability.reason || 'provider unavailable'} Nothing has been sent.`;

  return {
    intent:'dispatch',
    text:previewText,
    rows:items.slice(0,10).map((item,index)=>({id:index+1,title:item.title,detail:item.detail||'',meta:item.dueAt?`Source due ${String(item.dueAt).slice(0,10)}`:''})),
    attachments:files,
    actions:availability.available?['confirm_dispatch','cancel_action']:['cancel_action'],
    pendingAction:availability.available?{
      type:'work_dispatch',
      recipientId:Number(staff.id),
      recipientName:name,
      recipientEmail:staff.email || null,
      recipientMobile:staff.contact_number || null,
      channel,
      senderKey,
      dueAt,
      priority,
      requireReply,
      requireCompletion,
      subject,
      instruction,
      sourceKind:selection?.kind || 'file',
      items,
      attachmentIds:files.map(file=>file.id)
    }:null,
    state:{...(state||{}),dispatchDraft:{
      recipientId:Number(staff.id),recipientName:name,attachmentIds:files.map(file=>file.id),
      requireReply,requireCompletion,dueAt,channel,senderKey,priority,instruction
    }}
  };
}

async function prepareBatchAction(message, state) {
  const selection = state && state.selection;
  if (!selection || !Array.isArray(selection.items) || !selection.items.length) {
    return {
      intent:'action',
      text:'I do not have a current result set to turn into tasks yet. Ask me to find the items first, then tell me who should get them and by when.',
      rows:[],actions:[],state:state || {selection:null}
    };
  }

  const explicitDistribute = /responsible|each\s+(?:person|staff)|everyone|everybody|their\s+(?:own|responsible)|assigned\s+staff/.test(lower(message));
  const distribute = explicitDistribute || Boolean(state?.actionDraft?.distribute);
  const fallbackStaffId = Number(state?.actionDraft?.staffId || selection.staffId || 0) || null;
  const staff = distribute ? null : await resolveStaff(message, fallbackStaffId);
  if (!distribute && !staff) {
    return {
      intent:'action',
      text:'Tell me which staff member should receive these tasks, or say “assign each to the responsible person”.',
      rows:[],actions:[],state:{...state,actionDraft:{distribute:false,staffId:null}}
    };
  }
  if (distribute && !selection.items.some(item => Number(item.assignedTo || 0))) {
    return {
      intent:'action',
      text:'These results do not contain responsible staff assignments yet. Tell me which staff member should receive them.',
      rows:[],actions:[],state:{...state,actionDraft:{distribute:true,staffId:null}}
    };
  }
  const dueAt = parseDueAt(message);
  if (!dueAt) {
    return {
      intent:'action',
      text:distribute
        ? `I have the ${selection.items.length} item${selection.items.length===1?'':'s'} and their responsible staff. Tell me the deadline, for example “Friday 15:00”.`
        : `I have the ${selection.items.length} item${selection.items.length===1?'':'s'} and ${displayStaff(staff)}. Tell me the deadline, for example “Friday 15:00”.`,
      rows:[],actions:[],state:{...state,actionDraft:{distribute,staffId:staff ? Number(staff.id) : null}}
    };
  }

  const items = selection.items.slice(0,MAX_BATCH_TASKS);
  return {
    intent:'action',
    text:distribute
      ? `Ready to create up to ${items.length} task${items.length===1?'':'s'} for the responsible staff, due ${dueAt.slice(0,16).replace(' ',' at ')}. I will put each one under Cudo deadline monitoring.`
      : `Ready to create ${items.length} task${items.length===1?'':'s'} for ${displayStaff(staff)}, due ${dueAt.slice(0,16).replace(' ',' at ')}. I will put each one under Cudo deadline monitoring.`,
    rows:items.slice(0,10).map((item,index)=>({id:index+1,title:item.title,detail:item.detail || '',meta:item.dueAt ? `Source due ${String(item.dueAt).slice(0,10)}` : ''})),
    actions:['confirm_tasks','cancel_action'],
    pendingAction:{
      type:'create_tasks',
      assignedTo:staff ? Number(staff.id) : null,
      assignedName:staff ? (staff.full_name || staff.username || staff.email) : null,
      distribute,
      dueAt,
      priority:/urgent/.test(lower(message))?'urgent':/high/.test(lower(message))?'high':'normal',
      sourceKind:selection.kind,
      items
    },
    state:{...state,actionDraft:{distribute,staffId:staff ? Number(staff.id) : null}}
  };
}

async function createTasks({ userId, action }) {
  if (!action || action.type !== 'create_tasks') throw new Error('Invalid Cudo action.');
  const assignedTo = Number(action.assignedTo || 0);
  const distribute = Boolean(action.distribute);
  const dueAt = clean(action.dueAt, 30);
  const priority = ['normal','high','urgent'].includes(action.priority) ? action.priority : 'normal';
  const items = Array.isArray(action.items) ? action.items.slice(0,MAX_BATCH_TASKS) : [];
  if (!userId || (!assignedTo && !distribute) || !dueAt || !items.length) throw new Error('Staff member, items and deadline are required.');

  let staff = null;
  if (!distribute) {
    [[staff]] = await db.execute(`SELECT id,full_name,email,is_active FROM staff_users WHERE id=:id LIMIT 1`,{id:assignedTo});
    if (!staff || !Number(staff.is_active)) throw new Error('The selected staff member is not active.');
  }

  const created = [];
  const skipped = [];
  for (const item of items) {
    const targetStaffId = distribute ? Number(item.assignedTo || 0) : assignedTo;
    if (!targetStaffId) {
      skipped.push({title:clean(item.title || 'CRM item',180),reason:'No responsible staff assigned'});
      continue;
    }
    const sourceTitle = clean(item.title || 'CRM item', 120);
    const kind = clean(action.sourceKind || 'item', 40);
    const prefix = kind === 'upgrade' ? 'Upgrade follow-up' : kind === 'birthday' ? 'Birthday follow-up' : kind === 'deal' ? 'Deal follow-up' : kind === 'followup' ? 'Follow-up' : 'Cudo task';
    const title = `${prefix} · ${sourceTitle}`.slice(0,180);
    const message = [
      `Created by Cudo from a management result set.`,
      item.detail ? `Context: ${clean(item.detail,700)}` : '',
      item.clientId ? `Customer record: #${Number(item.clientId)}` : '',
      item.dueAt ? `Original/source date: ${String(item.dueAt).slice(0,19)}` : ''
    ].filter(Boolean).join('\n');

    const [[duplicate]] = await db.execute(`SELECT id FROM staff_tasks
      WHERE assigned_to=:targetStaffId AND title=:title
        AND status IN ${ACTIVE_TASK}
        AND due_at=:dueAt LIMIT 1`,{targetStaffId,title,dueAt});
    if (duplicate) {
      skipped.push({title,taskId:duplicate.id});
      continue;
    }

    const result = await sendAgentInstruction({
      issuedBy:userId,assignedTo:targetStaffId,title,message,dueAt,priority
    });
    created.push({title,taskId:result.taskId});
  }

  return {
    created,
    skipped,
    staffName:distribute ? 'responsible staff' : shortStaffName(staff.full_name || staff.email),
    dueAt
  };
}

async function getAlerts() {
  const [[summary]] = await db.execute(`SELECT
    (SELECT COUNT(*) FROM staff_tasks WHERE status IN ${ACTIVE_TASK} AND due_at<NOW()) overdue_tasks,
    (SELECT COUNT(*) FROM clients WHERE is_active=1 AND COALESCE(line_status,'active')<>'cancelled' AND next_upgrade_date<CURRENT_DATE()) overdue_upgrades,
    (SELECT COUNT(*) FROM inquiries WHERE status IN ${OPEN_INQUIRY} AND follow_up_at<NOW()) overdue_followups`);
  const items = [
    {key:'overdue_tasks',label:'Overdue tasks',count:Number(summary?.overdue_tasks||0)},
    {key:'overdue_upgrades',label:'Overdue upgrades',count:Number(summary?.overdue_upgrades||0)},
    {key:'overdue_followups',label:'Overdue follow-ups',count:Number(summary?.overdue_followups||0)}
  ];
  return { count:items.reduce((sum,item)=>sum+item.count,0), items };
}

async function answerCudo({ message, state = null, context = null, userId = null, attachmentIds = [] }) {
  let workingMessage = clean(message,5000);
  let workingState = state || {};
  let q = lower(workingMessage);
  if (!q) return {intent:'help',text:'Ask me about upgrades, birthdays, deals, tasks, follow-ups, staff activity or the customer currently open on screen.',rows:[],actions:['open_agent'],state:workingState || {selection:null}};

  const pendingStaff = workingState?.pendingStaff || null;
  if (pendingStaff) {
    if (/^(yes|yes please|correct|right|that'?s right|use that|use them|ok|okay)\b/.test(q)) {
      workingMessage = `${pendingStaff.originalMessage} ${pendingStaff.staffName}`;
      workingState = {...workingState,pendingStaff:null};
      q = lower(workingMessage);
    } else if (!detectIntent(workingMessage) && workingMessage.split(/\s+/).length <= 5) {
      workingMessage = `${pendingStaff.originalMessage} ${workingMessage}`;
      workingState = {...workingState,pendingStaff:null};
      q = lower(workingMessage);
    }
  }

  const selectionKind = workingState?.selection?.kind || null;
  const currentAttachmentIds = Array.isArray(attachmentIds) ? attachmentIds : [];
  const isDispatch = dispatchIntent(workingMessage,currentAttachmentIds)
    || (Boolean(workingState?.dispatchDraft) && (
      looksLikeDispatchDeadlineContinuation(workingMessage)
      || /^yes\b/.test(q)
    ));
  if (isDispatch) return prepareDispatchAction(workingMessage,workingState,{userId,attachmentIds:currentAttachmentIds.length?currentAttachmentIds:workingState?.dispatchDraft?.attachmentIds||[]});

  if (clientAssignmentIntent(workingMessage,workingState)) {
    return prepareClientReassignment(workingMessage,workingState);
  }

  const looksLikeActionContinuation = Boolean(selectionKind) && (
    actionIntent(workingMessage)
    || /\b(deadline|due)\b/.test(q)
    || /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow)\b/.test(q)
    || /^make\b/.test(q)
  );
  if (looksLikeActionContinuation) return prepareBatchAction(workingMessage,workingState);

  const directIntent = detectIntent(workingMessage);
  if (directIntent === 'client_attention') return queryClientAttention(workingMessage);
  if (directIntent === 'my_work') return queryMyWorkOperating(userId);
  if (directIntent === 'targets') return queryTargetsOperating(workingMessage);
  if (directIntent === 'office_scorecard') return queryOfficeScorecardOperating(workingMessage);
  if (directIntent === 'import_summary') return queryImportSummaryOperating(workingMessage);
  if (directIntent === 'context') return queryCurrentCustomer(context || {});

  const staffMatch = await resolveStaffMatch(workingMessage,workingState?.selection?.staffId || null);
  if (staffMatch.staff && staffMatch.needsConfirmation) {
    const staffName = staffMatch.staff.full_name || staffMatch.staff.username || staffMatch.staff.email;
    const staffDisplayName = shortStaffName(staffName);
    return {
      intent:'staff_confirmation',
      text:`I found a near staff-name match. I think “${staffMatch.matchedText || 'that name'}” means ${staffDisplayName}. Type “yes” to use ${staffDisplayName}, or type the correct staff name before I search the CRM.`,
      rows:[],
      actions:[],
      suggestions:[`Yes, use ${staffDisplayName}`],
      state:{
        ...workingState,
        pendingStaff:{
          staffId:Number(staffMatch.staff.id),
          staffName,
          originalMessage:workingMessage,
          confidence:staffMatch.confidence
        }
      }
    };
  }

  if (staffMatch.staff && !staffMatch.exact) {
    const canonical = staffMatch.staff.full_name || staffMatch.staff.username || staffMatch.staff.email;
    workingMessage = `${workingMessage} ${canonical}`;
    q = lower(workingMessage);
  }

  if (directIntent === 'birthdays') return queryBirthdays(workingMessage);
  if (directIntent === 'upgrades') return queryUpgrades(workingMessage);
  if (directIntent === 'deals') return queryDeals(workingMessage);
  if (directIntent === 'attendance') return queryAttendanceManagement(workingMessage);
  if (directIntent === 'unallocated_clients') return queryUnallocatedClients();
  if (directIntent === 'dispatch_status') return queryDispatchStatus(workingMessage,userId);
  if (directIntent === 'management_intelligence') {
    const resolvedStaffId = staffMatch.staff ? Number(staffMatch.staff.id) : null;
    const result = await answerManagementQuestion(workingMessage,{staffId:resolvedStaffId});
    return {
      ...result,
      actions:Array.isArray(result.actions)?result.actions:['open_agent'],
      state:{selection:null}
    };
  }
  if (directIntent === 'client_followup_activity') return queryClientFollowupActivity(workingMessage);
  if (directIntent === 'followups') return queryFollowups(workingMessage);
  if (directIntent === 'office_work') return queryOfficeWork(workingMessage);
  if (directIntent === 'tasks') return queryTasks(workingMessage);
  if (directIntent === 'staff') return queryStaffActivity(workingMessage);

  const periodRefinement = Boolean(selectionKind)
    && /(last|past|previous|today|yesterday|this\s+week|this\s+month|\d+\s+(?:days?|weeks?|months?))/.test(q);
  if (periodRefinement) {
    const staffName = workingState?.selection?.staffName || '';
    const synthetic = [selectionKind === 'followup' ? 'follow-up' : selectionKind, staffName, workingMessage].filter(Boolean).join(' ');
    if (selectionKind === 'birthday') return queryBirthdays(synthetic);
    if (selectionKind === 'upgrade') return queryUpgrades(synthetic);
    if (selectionKind === 'deal') return queryDeals(synthetic);
    if (selectionKind === 'client_followup_activity') return queryClientFollowupActivity(synthetic);
    if (selectionKind === 'followup') return queryFollowups(synthetic);
    if (selectionKind === 'office_work') return queryOfficeWork(synthetic);
    if (selectionKind === 'attendance') return queryAttendanceManagement(synthetic);
    if (selectionKind === 'task') return queryTasks(synthetic);
  }

  if (dispatchIntent(workingMessage,currentAttachmentIds)) return prepareDispatchAction(workingMessage,workingState,{userId,attachmentIds:currentAttachmentIds});
  if (clientAssignmentIntent(workingMessage,workingState)) return prepareClientReassignment(workingMessage,workingState);
  if (actionIntent(workingMessage)) return prepareBatchAction(workingMessage,workingState);

  if (/^(hi|hello|hey|help|what can you do)[.!? ]*$/.test(q)) {
    return {
      intent:'help',
      text:'I use the Talk2Me CRM as my source of truth. Ask me about clients, staff work, attendance, tasks, query bottlenecks, packages, towns, files and deals. You can also attach a file and ask me to send work or documents to a staff member.',
      rows:[],
      actions:['open_agent'],
      state:workingState || {selection:null},
      suggestions:['Was all staff at work today?','Show me unallocated clients','What work has Gerda got left for today?']
    };
  }

  return queryDatabaseFirstFallback(workingMessage);
}

module.exports = {
  answerCudo,
  createTasks,
  getAlerts,
  parsePeriod,
  parseDueAt,
  looksLikeDispatchDeadlineContinuation,
  resolveStaff,
  resolveStaffMatch,
  nameSimilarity,
  staffFuzzyAllowed,
  clientAttentionIntent,
  detectIntent,
  numberWordsToDigits,
  shortStaffName,
  parseIndexSelector,
  clientAssignmentIntent,
  prepareClientReassignment,
  queryAttendanceManagement,
  queryUnallocatedClients,
  queryClientAttention,
  queryMyWorkOperating,
  queryTargetsOperating,
  queryOfficeScorecardOperating,
  queryImportSummaryOperating,
  queryDatabaseFirstFallback,
  dispatchIntent,
  prepareDispatchAction,
  recentDispatchStatus,
  queryDispatchStatus
};
