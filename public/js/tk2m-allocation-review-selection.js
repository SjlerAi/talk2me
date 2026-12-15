'use strict';
(() => {
 const batch=document.getElementById('allocation-batch'),batchCount=document.getElementById('allocation-batch-count');
 if(batch&&batchCount){
  const choices=()=>Array.from(batch.elements).filter(n=>n.name==='destination'&&n.value&&!n.disabled);
  const updateBatch=()=>{batchCount.textContent=choices().length+' customer(s) have a receiving consultant selected. No transfer until confirmation.';};
  document.addEventListener('change',e=>{if(e.target.form===batch&&e.target.name==='destination')updateBatch();});
  batch.addEventListener('submit',e=>{if(!choices().length){e.preventDefault();batchCount.textContent='Choose at least one receiving consultant on a customer card first. Nothing was transferred.';batchCount.scrollIntoView({block:'center'});}});
  // Prevent quietly abandoning prepared destinations while changing page/filter.
  document.addEventListener('submit',e=>{if(e.target!==batch&&choices().length&&e.target.action?.endsWith('/filter')&&!window.confirm('Your consultant choices on this page have not been transferred. Change filters or page and discard them?'))e.preventDefault();});
  updateBatch();
 }
 const form=document.getElementById('allocation-transfer');
 if(!form)return;
 const notice=document.getElementById('allocation-selection-notice'),count=document.getElementById('allocation-selection-count');
 const checked=name=>Array.from(form.elements).filter(n=>n.type==='checkbox'&&n.name===name&&n.checked&&!n.disabled).length;
 function update(){count.textContent=checked('group')+' customer group(s) selected · '+checked('line')+' individual line(s) selected. Choose the corresponding review button.';}
 function inform(message){notice.textContent=message;notice.hidden=false;notice.focus();notice.scrollIntoView({block:'center'});}
 document.addEventListener('change',e=>{
  if(e.target.form===form&&e.target.matches('input[name="group"],input[name="line"]')){update();notice.hidden=true;}
 });
 form.addEventListener('submit',e=>{
  const mode=e.submitter?.value;
  if(['whole','complete'].includes(mode)&&checked('group')===0){
   e.preventDefault();inform('Tick at least one entire customer portfolio below, then choose Review entire customer transfer. Nothing was transferred.');
  }else if(mode==='lines'&&checked('line')===0){
   e.preventDefault();inform('Open View and select individual lines below a customer and tick at least one line, then choose Review selected lines. To move a whole customer, use the entire-customer checkbox and button instead. Nothing was transferred.');
  }else if(!['whole','complete','lines'].includes(mode)){
   e.preventDefault();inform('Choose whether to review entire customers or individual lines. Nothing was transferred.');
  }
 });
 update();
 if(!notice.hidden){notice.focus();notice.scrollIntoView({block:'center'});}
})();
