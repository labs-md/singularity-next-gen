const data = await fetch("/snapshot").then(r => r.json());
const {quote,task,thread,source} = data;
const screen = document.querySelector("main");
const picker = document.querySelector("#role");
const names = {A:"Chat-first",B:"Decision inbox",C:"Today timeline"};
const roles = ["owner","field","handover"];
const url = new URL(location.href);
let role = roles.includes(url.searchParams.get("role")) ? url.searchParams.get("role") : "owner";
let variant = Object.hasOwn(names,url.searchParams.get("variant")) ? url.searchParams.get("variant") : "A";
const sessions = new Map();
const escape = v => String(v).replace(/[&<>"']/g,c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const button = (id,text,secondary=false) => '<button class="'+(secondary?"secondary":"primary")+'" data-action="'+id+'">'+text+'</button>';
const time = iso => iso.slice(11,16);
const money = quote.amount.toLocaleString("en-GB");
const equipment = {"light-kit":"Lighting kit","sound-kit":"Sound kit","stand-kit":"Stand kit"}[quote.unit];
const date = new Date(quote.date).toLocaleDateString("en-GB",{day:"numeric",month:"long",timeZone:"UTC"});
const jobs = {
  owner:{kind:"Outgoing quote",title:quote.customer,detail:equipment+" · "+date,open:"Review quote",intro:"I’ve prepared the garden social quote. It needs your approval before I can send it.",time:"08:55"},
  field:{kind:"Collection prep",title:"Lighting kit pickup",detail:time(task.plannedStart)+"–"+time(task.dueAt)+" · Rental desk",open:"View assignment",intro:"There’s a lighting kit to get ready this morning. Can you take the collection shift?",time:"09:05"},
  handover:{kind:"Customer handover",title:thread.customer,detail:"Repair question · Email",open:"Read handover",intro:"I answered the collection question. The playbook doesn’t cover repairs, so I promised someone would follow up.",time:time(thread.messages.at(-1).at)}
};
function state() {
  const key = variant+role;
  if (!sessions.has(key)) sessions.set(key,{open:false,active:false,done:"",checked:new Set(),note:"",photo:false,draft:"",sent:""});
  return sessions.get(key);
}
function details(s) {
  if(role==="owner") return '<h3>Quote to send</h3><article class="paper"><small>To '+escape(quote.customer)+'</small><p>'+equipment+' rental for '+date+'.</p><strong class="price">'+money+'</strong><small>minor units · rental total</small></article><p class="context">“'+escape(quote.text)+'”</p><p>Prepared by the '+escape(data.preparer)+'. Sending a price to a customer needs your approval.</p>'+button("approve","Approve & send")+button("decline","Decline quote",true);
  if(role==="field") return '<h3>'+escape(task.definitionOfDone)+'</h3><small>Assigned to '+escape(data.crew)+' · '+time(task.plannedStart)+'–'+time(task.dueAt)+'</small>'+(s.active?
    '<h4>Collection checklist</h4>'+task.checklist.map((t,i)=>'<label class="check"><input type="checkbox" value="'+i+'" '+(s.checked.has(i)?"checked":"")+'>'+escape(t)+'</label>').join("")+
    '<label class="entry">Report note<textarea id="note" placeholder="How did the kit check go?">'+escape(s.note)+'</textarea></label>'+
    button("photo",s.photo?"✓ Photo placeholder attached":"＋ Add photo placeholder",true)+button("done","File report & mark done"):
    button("confirm","Confirm assignment"));
  return '<h3>Collection and repairs</h3><p class="reason">'+(thread.escalations.at(-1)==="no_answer"?"The playbook has no answer about repairs.":"The worker requested a handover.")+'</p>'+
    thread.messages.map(m=>'<div class="message '+m.direction+'"><small>'+escape(m.direction==="in"?thread.customer:"Desk worker")+' · '+time(m.at)+'</small>'+escape(m.customerData?.text??m.text)+(m.sources?'<details><summary>'+escape(source.title)+' · v'+source.version+'</summary><p>'+escape(source.body)+'</p></details>':'')+'</div>').join("")+
    (s.active?'<p class="reason">You have the conversation. The worker is paused.</p>'+(s.sent?
    '<div class="message out"><small>Your reply</small>'+escape(s.sent)+'</div>'+button("resolve","Resolve conversation")+button("return","Hand back to worker",true):
    '<label class="entry">Your reply<textarea id="draft" placeholder="Write to '+escape(thread.customer)+'">'+escape(s.draft)+'</textarea></label>'+button("send","Send reply")):button("take","Take over conversation"));
}
function result(s) {
  return '<div class="receipt"><small>✓ Completed</small><h3>'+escape(s.done)+'</h3>'+(role==="field"?'<p>'+escape(s.note)+'</p><small>'+s.checked.size+' steps checked · Photo attached</small>':role==="handover"?'<p>'+escape(s.sent)+'</p>':'')+'</div>';
}
function card(j,s) {
  if(variant==="A" && role==="owner") return '<section class="card"><small class="kind"><b></b>Quote to send</small><h2>'+escape(quote.customer)+'</h2><p>'+escape(j.detail)+'</p><strong class="price">'+money+' <small>minor units</small></strong>'+button("approve","Approve & send")+button("decline","Decline quote",true)+'</section>';
  return '<section class="card"><small class="kind"><b></b>'+j.kind+'</small><h2>'+escape(j.title)+'</h2><p>'+escape(j.detail)+'</p>'+(s.open ? details(s) : variant==="C" && role==="field" ? button("confirm","Confirm assignment") : button("open",s.active?"Continue work":j.open))+'</section>';
}
function timeline(j,s) {
  const items = role==="field"?[[j.time,"Assignment proposed"],[time(task.plannedStart),"Start kit preparation"],[time(task.dueAt),"Kit ready for collection"]]:
    role==="owner"?[["08:50","Garden social inquiry"],[j.time,"Quote prepared"]]:
    thread.messages.map(m=>[time(m.at),m.direction==="in"?"Customer email":"Desk worker replied"]);
  return '<small class="eyebrow">Sunday · January 31</small><h1>Today</h1><div class="calendar">'+[26,27,28,29,30,31,1].map((d,i)=>'<div class="'+(d===31?"current":"")+'"><small>'+["T","W","T","F","S","S","M"][i]+'</small>'+d+'</div>').join("")+'</div><h4>'+(s.done?'Completed':'Pinned · Needs you')+'</h4>'+(s.done?result(s):card(j,s))+'<h4>Day schedule</h4><ol class="schedule">'+items.map(([t,n])=>'<li><time>'+t+'</time><span>'+n+'</span></li>').join("")+'</ol>';
}
function render(focus=false) {
  const s = state(), j = jobs[role];
  document.body.dataset.variant=variant;
  picker.value=role;
  url.searchParams.set("variant",variant);url.searchParams.set("role",role);history.replaceState(null,"",url);
  document.querySelector("#variant").textContent=variant+" ("+names[variant]+")";
  if(variant==="A") screen.innerHTML='<small class="eyebrow">Team conversation</small><h1>Rental desk</h1><div class="dateline">Sunday, January 31</div><div class="sender"><i>✳</i> Desk worker <time>'+j.time+'</time></div><p class="bubble">'+j.intro+'</p>'+(s.done?result(s):card(j,s));
  if(variant==="B") screen.innerHTML=s.open&&!s.done?button("back","← Inbox",true)+'<small class="eyebrow">'+j.kind+'</small><h1>'+escape(j.title)+'</h1>'+details(s):
    '<small class="eyebrow">Personal queue</small><h1>Decision inbox</h1><div class="count">'+(s.done?'00':'01')+'<span>waiting on you</span></div>'+(s.done?result(s):'<button class="ticket" data-action="open"><small>'+j.kind+' <time>'+j.time+'</time></small><strong>'+escape(j.title)+'</strong><span>'+escape(j.detail)+'</span><b>'+j.open+' →</b></button>');
  if(variant==="C") screen.innerHTML=timeline(j,s);
  updateButtons();
  if(focus) {
    const target=s.done?screen.querySelector(".receipt"):s.open?(screen.querySelector(".reason:last-of-type")??screen.querySelector("h3")??screen):screen;
    target.tabIndex=-1;target.focus({preventScroll:true});target.scrollIntoView({block:"nearest"});
  }
}
function updateButtons(){
  const s=state(), done=screen.querySelector('[data-action="done"]'), send=screen.querySelector('[data-action="send"]');
  if(done) done.disabled=s.checked.size!==task.checklist.length||!s.note.trim()||!s.photo;
  if(send) send.disabled=!s.draft.trim();
}
screen.oninput=e=>{
  const s=state(), t=e.target;
  if(t.type==="checkbox") { if(t.checked)s.checked.add(+t.value);else s.checked.delete(+t.value); }
  if(t.id==="note"||t.id==="draft")s[t.id]=t.value;
  updateButtons();
};
screen.onclick=e=>{
  const action=e.target.closest("[data-action]")?.dataset.action;
  if(!action)return;
  const s=state();
  if(action==="open"||action==="back")s.open=action==="open";
  if(action==="confirm"||action==="take"){s.active=true;s.open=true;}
  if(action==="photo"){s.photo=true;e.target.textContent="✓ Photo placeholder attached";updateButtons();return;}
  if(action==="send")s.sent=s.draft.trim();
  const outcomes={approve:"Quote approved and sent",decline:"Quote declined",done:"Collection report filed",resolve:"Conversation resolved",return:"Returned to the desk worker"};
  if(outcomes[action])s.done=outcomes[action];
  render(true);
  if(action==="take")screen.querySelector("textarea")?.focus();
  if(action==="send")screen.querySelector('[data-action="resolve"]')?.focus();
  document.querySelector("#status").textContent=s.done||({confirm:"Assignment confirmed",send:"Reply sent",take:"Conversation taken over"}[action]??"");
};
function switchTo(delta){variant="ABC"[("ABC".indexOf(variant)+delta+3)%3];render();screen.scrollTop=0;}
document.querySelector("#prev").onclick=()=>switchTo(-1);
document.querySelector("#next").onclick=()=>switchTo(1);
picker.onchange=()=>{role=picker.value;render();screen.scrollTop=0;};
document.onkeydown=e=>{
  if(e.altKey||e.ctrlKey||e.metaKey||e.target.closest("input,textarea,select,[contenteditable]"))return;
  if(["ArrowLeft","ArrowRight"].includes(e.key)){e.preventDefault();switchTo(e.key==="ArrowRight"?1:-1);}
};
render();
