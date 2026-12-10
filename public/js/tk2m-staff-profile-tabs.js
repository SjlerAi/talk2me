'use strict';
(function(){
 const nav=document.querySelector('[data-staff-profile-nav]');
 if(!nav)return;
 const buttons=[...nav.querySelectorAll('[data-staff-profile-tab]')];
 const panels=new Map(buttons.map(b=>[b.dataset.staffProfileTab,document.getElementById(b.dataset.staffProfileTab)]));
 if(buttons.length!==2||[...panels.values()].some(p=>!p))return;
 function show(key){
  if(!panels.has(key))return;
  for(const b of buttons){const selected=b.dataset.staffProfileTab===key;b.setAttribute('aria-pressed',String(selected));panels.get(b.dataset.staffProfileTab).hidden=!selected;}
 }
 for(const b of buttons)b.addEventListener('click',()=>show(b.dataset.staffProfileTab));
 const saved=new URLSearchParams(location.search).get('delegations_saved')==='1';
 show(saved||location.hash==='#staff-responsibilities'?'staff-responsibilities':'staff-profile-details');
})();
