'use strict';
(function(){
 const form=document.getElementById('upgrade-selection');
 if(!form)return;
 const boxes=[...form.querySelectorAll('input[name=periods]')],all=boxes.find(b=>b.value==='all'),staff=form.elements.staff_id;
 function update(){
  const selected=boxes.filter(b=>b.checked),valid=selected.length>0&&!(all?.checked&&selected.length!==1);
  const recipient=staff&&/^[1-9]\d*$/.test(staff.value);
  form.querySelectorAll('[data-upgrade-send]').forEach(b=>{b.disabled=!valid||!recipient;});
  const run=form.querySelector('button[type=submit]:not([data-upgrade-send])');if(run)run.disabled=!valid;
 }
 form.addEventListener('change',e=>{
  if(boxes.includes(e.target)&&e.target.checked){
   if(e.target===all)boxes.forEach(b=>{if(b!==all)b.checked=false;});
   else if(all)all.checked=false;
  }
  update();
 });
 update();
})();
