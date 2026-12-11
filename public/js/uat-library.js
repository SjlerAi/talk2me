(() => {
  'use strict';

  const configNode=document.getElementById('library-config');
  const config=configNode?JSON.parse(configNode.textContent||'{}'):{};
  const basePath=String(config.basePath||'');
  const app=document.querySelector('[data-library-app]');
  if(!app)return;

  const requestedCategory=new URLSearchParams(window.location.search).get('category');
  const initialCategory=String(requestedCategory||'').trim().slice(0,80)||'all';
  const state={documents:[],categories:[],suggestedCategories:[],canManage:false,canManageManuals:false,canPublishLibrary:false,canPublishDeals:false,publishToken:null,publicationCategories:[],canRestore:false,category:initialCategory,search:'',status:'active',selected:null};
  const grid=app.querySelector('[data-library-grid]');
  const count=app.querySelector('[data-library-count]');
  const resultTitle=app.querySelector('[data-library-result-title]');
  const categoryList=app.querySelector('[data-library-category-list]');
  const filters=app.querySelector('[data-library-filters]');
  const featured=app.querySelector('[data-library-featured]');
  const featuredGrid=app.querySelector('[data-library-featured-grid]');
  const searchInput=app.querySelector('[data-library-search]');
  const adminButton=app.querySelector('[data-library-admin]');
  const refreshButton=app.querySelector('[data-library-refresh]');
  const viewer=document.querySelector('[data-library-viewer]');
  const viewerBody=viewer.querySelector('[data-viewer-body]');
  const viewerTitle=viewer.querySelector('[data-viewer-title]');
  const viewerCategory=viewer.querySelector('[data-viewer-category]');
  const viewerMeta=viewer.querySelector('[data-viewer-meta]');
  const viewerDownload=viewer.querySelector('[data-viewer-download]');
  const viewerFavourite=viewer.querySelector('[data-viewer-favourite]');
  const adminDialog=document.querySelector('[data-library-admin-dialog]');
  const uploadForm=document.querySelector('[data-library-upload-form]');
  const adminDocuments=document.querySelector('[data-admin-documents]');
  const archiveTab=document.querySelector('[data-library-archive-tab]');
  const archiveList=document.querySelector('[data-library-archive-list]');
  const snapshotsList=document.querySelector('[data-snapshot-list]');
  const snapshotMonth=document.querySelector('[data-snapshot-month]');
  const replaceDialog=document.querySelector('[data-library-replace-dialog]');
  const replaceForm=document.querySelector('[data-library-replace-form]');
  const categoryOptions=document.getElementById('library-category-options');
  const uploadFiles=uploadForm.querySelector('[name="files"]');
  const uploadFilesList=uploadForm.querySelector('[data-upload-files]');
  const uploadCategory=uploadForm.querySelector('[name="category"]');
  const uploadDeals=document.querySelector('[data-upload-deals]');
  const uploadManuals=document.querySelector('[data-upload-manuals]');
  const uploadAccess=uploadForm.querySelector('[name="access_level"]');
  const uploadFavourite=uploadForm.querySelector('[name="company_favourite"]');
  const manualsPublishersTab=document.querySelector('[data-library-manuals-publishers-tab]');
  const manualsStaff=document.querySelector('[data-library-manual-staff]');
  const manualsPublisherStatus=document.querySelector('[data-library-manual-publishers]');
  const documentsTab=document.querySelector('[data-admin-tab="documents"]');
  const snapshotsTab=document.querySelector('[data-admin-tab="snapshots"]');

  const esc=value=>String(value==null?'':value).replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  const formatBytes=value=>{
    const bytes=Number(value||0);
    if(bytes<1024)return `${bytes} B`;
    if(bytes<1024*1024)return `${(bytes/1024).toFixed(bytes<10240?1:0)} KB`;
    return `${(bytes/(1024*1024)).toFixed(1)} MB`;
  };
  const formatDate=value=>{
    if(!value)return '';
    const d=new Date(value);
    if(Number.isNaN(d.getTime()))return String(value);
    return d.toLocaleString([],{year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
  };
  const iconFor=doc=>({image:'▧',pdf:'PDF',spreadsheet:'XL',document:'W',presentation:'P',text:'TXT',download:'FILE'}[doc.previewKind]||'FILE');
  const officeLabel=doc=>({document:'Open in Word',spreadsheet:'Open in Excel',presentation:'Open in PowerPoint'}[doc.previewKind]||'');

  async function request(url,options={}){
    const response=await fetch(basePath+url,{credentials:'same-origin',cache:'no-store',...options});
    const type=response.headers.get('content-type')||'';
    const payload=type.includes('application/json')?await response.json():null;
    if(!response.ok)throw new Error(payload?.error||`Request failed (${response.status})`);
    return payload;
  }

  function fileUrl(versionId,download=false){
    return `${basePath}/api/uat/library/files/${versionId}${download?'?download=1':''}`;
  }

  function cardHtml(doc,{compact=false}={}){
    const image=doc.previewKind==='image'&&doc.versionId
      ? `<img src="${esc(fileUrl(doc.versionId))}" alt="">`
      : esc(iconFor(doc));
    return `<article class="library-card ${doc.companyFavourite?'is-featured':''}" data-library-open="${doc.id}">
      ${state.canManage&&(doc.category!=='Manuals'||state.canManageManuals)?`<button type="button" class="library-delete" data-library-delete="${doc.id}" aria-label="Delete ${esc(doc.title)}" title="Delete this file">Delete</button>`:''}
      <button type="button" class="library-star ${doc.favourite?'is-active':''}" data-library-star="${doc.id}" aria-label="${doc.favourite?'Remove favourite':'Add favourite'}">${doc.favourite?'★':'☆'}</button>
      <div class="library-card-preview">${image}</div>
      <div class="library-card-copy">
        <span>${esc(doc.category)} · V${doc.versionNumber||1}</span>
        <strong title="${esc(doc.title)}">${esc(doc.title)}</strong>
        ${compact?'':`<p>${esc(doc.description||doc.originalName||'')}</p>`}
        <div class="library-card-meta"><span>${esc(officeLabel(doc)||doc.extension||'file')}</span><span>${esc(formatBytes(doc.bytes))}</span></div>
      </div>
    </article>`;
  }

  function visibleDocs(){
    const search=state.search.toLowerCase();
    return state.documents.filter(doc=>{
      if(state.category==='favourites'&&!doc.favourite)return false;
      if(state.category!=='all'&&state.category!=='favourites'&&doc.category!==state.category)return false;
      if(search){
        const hay=[doc.title,doc.description,doc.category,doc.originalName].join(' ').toLowerCase();
        if(!hay.includes(search))return false;
      }
      return true;
    });
  }

  function renderCategories(){
    const dynamicCategories=state.categories.filter(category=>category!=='Deals'&&category!=='Manuals');
    categoryList.innerHTML=dynamicCategories.map(category=>`<button type="button" class="${state.category===category?'is-active':''}" data-library-category="${esc(category)}"><span>▣</span><strong>${esc(category)}</strong></button>`).join('');
    app.querySelectorAll('[data-library-category]').forEach(button=>button.classList.toggle('is-active',button.dataset.libraryCategory===state.category));
    categoryOptions.innerHTML=(state.canManage?state.suggestedCategories:state.publicationCategories).map(category=>`<option value="${esc(category)}"></option>`).join('');
  }

  function renderFilters(){
    const types=[
      ['all','All'],
      ['image','Images'],
      ['pdf','PDF'],
      ['spreadsheet','Spreadsheets'],
      ['document','Word'],
      ['presentation','Presentations']
    ];
    filters.innerHTML=types.map(([key,label])=>`<button type="button" data-library-type="${key}">${label}</button>`).join('');
  }

  function render(){
    const docs=visibleDocs();
    count.textContent=String(docs.length);
    resultTitle.textContent=state.category==='all'?'All files':state.category==='favourites'?'My favourites':state.category;
    const emptyHeading=state.search?'No matching documents':state.category!=='all'?'No published files in this section':'No published documents available';
    const emptyHelp=state.search?'Try another search.':state.category!=='all'?'Choose All files to see other published documents.':'New uploads appear automatically. Files archived on the 7th are hidden from staff; an Owner can republish them from Manage Library → Archive.';
    grid.innerHTML=docs.length?docs.map(doc=>cardHtml(doc)).join(''):`<div class="library-empty"><strong>${emptyHeading}</strong><span>${emptyHelp}</span></div>`;
    const company=state.documents.filter(doc=>doc.companyFavourite&&doc.status==='active').slice(0,8);
    featured.hidden=!company.length;
    featuredGrid.innerHTML=company.map(doc=>cardHtml(doc,{compact:true})).join('');
    renderCategories();
  }

  async function load(status=state.status){
    state.status=status;
    const data=await request(`/api/uat/library/bootstrap?status=${encodeURIComponent(status)}`);
    state.documents=data.documents||[];
    state.categories=data.categories||[];
    state.suggestedCategories=data.suggestedCategories||[];
    state.canManage=Boolean(data.canManage);
    state.canManageManuals=Boolean(data.canManageManuals);
    state.canPublishLibrary=Boolean(data.canPublishLibrary);
    state.canPublishDeals=Boolean(data.canPublishDeals);
    state.publishToken=data.publishToken||null;
    state.publicationCategories=data.publicationCategories||[];
    state.canRestore=Boolean(data.canRestore);
    adminButton.hidden=!(state.canManage||state.canManageManuals||state.canPublishLibrary||state.canPublishDeals);
    if(adminButton.hidden&&adminDialog.open)adminDialog.close();
    if(archiveTab)archiveTab.hidden=!state.canRestore;
    if(manualsPublishersTab)manualsPublishersTab.hidden=!state.canRestore;
    if(documentsTab)documentsTab.hidden=!state.canManage;
    if(snapshotsTab)snapshotsTab.hidden=!state.canManage;
    if(uploadDeals)uploadDeals.hidden=!(state.canManage||state.canPublishDeals);
    if(uploadManuals)uploadManuals.hidden=!state.canManageManuals;
    uploadCategory.readOnly=!state.canManage&&!state.canPublishLibrary;
    if(!state.canManage&&!state.publicationCategories.includes(uploadCategory.value))
      uploadCategory.value=state.publicationCategories.includes(state.category)?state.category:(state.publicationCategories[0]||'');
    syncUploadDeals();
    renderFilters();
    render();
    if(state.canManage)renderAdminDocuments();
  }

  async function toggleFavourite(id){
    const result=await request(`/api/uat/library/documents/${id}/favourite`,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
    const doc=state.documents.find(item=>Number(item.id)===Number(id));
    if(doc)doc.favourite=Boolean(result.favourite);
    render();
    if(state.selected&&Number(state.selected.id)===Number(id)){
      state.selected.favourite=Boolean(result.favourite);
      viewerFavourite.textContent=result.favourite?'★ Favourite':'☆ Favourite';
    }
  }

  async function deleteDocument(id){
    if(!state.canManage)return;
    const doc=state.documents.find(item=>Number(item.id)===Number(id));
    if(!doc)return;
    if(doc.category==='Manuals'&&!state.canManageManuals)return;
    const confirmed=window.confirm(`Delete "${doc.title}" permanently?\n\nThis removes the Library item and all of its uploaded versions/files. Existing month-end snapshot ZIPs are not changed.`);
    if(!confirmed)return;
    await request(`/api/uat/library/documents/${id}`,{method:'DELETE'});
    if(state.selected&&Number(state.selected.id)===Number(id)){
      state.selected=null;
      if(viewer.open)viewer.close();
    }
    await load(state.status);
  }

  async function spreadsheetPreview(doc,sheet=''){
    viewerBody.innerHTML='<div class="library-no-preview"><strong>Loading spreadsheet…</strong></div>';
    const data=await request(`/api/uat/library/documents/${doc.id}/preview${sheet?'?sheet='+encodeURIComponent(sheet):''}`);
    const maxCols=Math.max(0,...(data.rows||[]).map(row=>row.length));
    const table=(data.rows||[]).map(row=>`<tr>${Array.from({length:maxCols},(_,i)=>`<td>${esc(row[i]??'')}</td>`).join('')}</tr>`).join('');
    viewerBody.innerHTML=`<section class="library-sheet"><div class="library-sheet-tabs">${(data.sheets||[]).map(name=>`<button type="button" class="${name===data.sheet?'is-active':''}" data-sheet-name="${esc(name)}">${esc(name)}</button>`).join('')}</div><table><tbody>${table}</tbody></table>${data.truncated?'<div class="library-empty">Preview limited to the first 200 rows. Download the original for the full workbook.</div>':''}</section>`;
    viewerBody.querySelectorAll('[data-sheet-name]').forEach(button=>button.onclick=()=>spreadsheetPreview(doc,button.dataset.sheetName));
  }

  async function openDocument(id){
    const data=await request(`/api/uat/library/documents/${id}`);
    const doc=data.document;
    state.selected=doc;
    viewerTitle.textContent=doc.title;
    viewerCategory.textContent=doc.category;
    viewerMeta.textContent=`Version ${doc.versionNumber} · ${formatBytes(doc.bytes)} · ${doc.uploadedByName||''} · ${formatDate(doc.versionCreatedAt)}`;
    viewerDownload.href=fileUrl(doc.versionId,true);
    viewerFavourite.textContent=doc.favourite?'★ Favourite':'☆ Favourite';
    viewerBody.innerHTML='';
    if(doc.previewKind==='image'){
      viewerBody.innerHTML=`<img src="${esc(fileUrl(doc.versionId))}" alt="${esc(doc.title)}">`;
    }else if(doc.previewKind==='pdf'||doc.previewKind==='text'){
      viewerBody.innerHTML=`<iframe title="${esc(doc.title)}" src="${esc(fileUrl(doc.versionId))}#view=FitH"></iframe>`;
    }else if(doc.previewKind==='spreadsheet'){
      spreadsheetPreview(doc).catch(error=>{viewerBody.innerHTML=`<div class="library-no-preview"><strong>Could not preview spreadsheet</strong><p>${esc(error.message)}</p></div>`;});
    }else{
      viewerBody.innerHTML=`<div class="library-no-preview"><strong>Original file ready</strong><p>Talk2Me keeps the original ${esc(doc.extension||'file')} safely in the Library. Use Download original to open it in the appropriate Office application.</p></div>`;
    }
    viewer.showModal();
  }

  function renderAdminDocuments(){
    if(!state.canManage)return;
    adminDocuments.innerHTML=state.documents.filter(doc=>doc.category!=='Manuals'||state.canManageManuals).length?state.documents.filter(doc=>doc.category!=='Manuals'||state.canManageManuals).map(doc=>`<article class="library-admin-row">
      <div><strong>${esc(doc.title)}</strong><small>${esc(doc.category)} · V${doc.versionNumber} · ${esc(doc.status)} · ${esc(doc.originalName)}</small></div>
      <div class="library-admin-row-actions">
        <button type="button" data-admin-replace="${doc.id}">New version</button>
        <button type="button" data-admin-edit="${doc.id}">Edit</button>
        <button type="button" data-admin-archive="${doc.id}" data-status="${doc.status==='active'?'archived':'active'}">${doc.status==='active'?'Archive':'Restore'}</button>
        <button type="button" class="danger" data-library-delete="${doc.id}">Delete</button>
      </div>
    </article>`).join(''):'<div class="library-empty">No documents yet.</div>';
  }

  async function loadArchive(){
    if(!state.canRestore||!archiveList)return;
    archiveList.innerHTML='<div class="library-empty">Loading archived files…</div>';
    const data=await request('/api/uat/library/bootstrap?status=archived');
    const archived=(data.documents||[]).filter(doc=>doc.status==='archived');
    archiveList.innerHTML=archived.length?archived.map(doc=>`<article class="library-admin-row">
      <div><strong>${esc(doc.title)}</strong><small>${esc(doc.category)} · V${doc.versionNumber} · ${esc(doc.originalName)} · ${esc(formatDate(doc.versionCreatedAt))}</small></div>
      <div class="library-admin-row-actions">
        ${doc.versionId?`<a href="${esc(fileUrl(doc.versionId,true))}" target="_blank" rel="noopener">Download</a>`:''}
        <button type="button" class="library-archive-restore" data-library-restore="${doc.id}">Restore for staff</button>
      </div>
    </article>`).join(''):'<div class="library-empty">No archived documents. New files will appear here after the next monthly archive.</div>';
  }
  async function loadSnapshots(){
    if(!state.canManage)return;
    const data=await request('/api/uat/library/snapshots');
    snapshotsList.innerHTML=(data.snapshots||[]).length?data.snapshots.map(item=>`<article class="library-admin-row"><div><strong>${esc(item.month)} snapshot</strong><small>${item.documentCount} documents · ${formatBytes(item.bytes)} · ${esc(item.createdByName)} · ${formatDate(item.createdAt)}</small></div><div class="library-admin-row-actions"><a href="${basePath}/api/uat/library/snapshots/${item.id}">Download ZIP</a></div></article>`).join(''):'<div class="library-empty">No month-end snapshots yet.</div>';
  }

  function setCategory(category){
    state.category=String(category||'all');
    const url=new URL(window.location.href);
    if(state.category==='all')url.searchParams.delete('category');
    else url.searchParams.set('category',state.category);
    window.history.replaceState({},'',url);
    render();
  }

  // Deals and Manuals are categories in the same Library upload workflow.
  // The server enforces the exact granted category; navigation does not grant management.
  function syncUploadDeals(){
    if(!uploadCategory)return;
    if(uploadCategory.readOnly&&!state.publicationCategories.includes(uploadCategory.value))
      uploadCategory.value=state.publicationCategories[0]||'';
    const selected=uploadCategory.value.trim().toLowerCase();
    const manual=selected==='manuals';
    uploadDeals?.classList.toggle('is-active',selected==='deals');
    uploadManuals?.classList.toggle('is-active',manual);
    if(uploadAccess){
      if(manual||!state.canManage)uploadAccess.value='all';
      uploadAccess.disabled=manual||!state.canManage;
    }
    if(uploadFavourite){
      if(manual||!state.canManage)uploadFavourite.checked=false;
      uploadFavourite.disabled=manual||!state.canManage;
    }
  }

  uploadDeals?.addEventListener('click',()=>{
    if(!state.canManage&&!state.canPublishDeals)return;
    uploadCategory.value='Deals';
    syncUploadDeals();
    uploadCategory.focus();
  });
  uploadManuals?.addEventListener('click',()=>{
    if(!state.canManageManuals)return;
    uploadCategory.value='Manuals';
    syncUploadDeals();
    uploadCategory.focus();
  });
  uploadCategory?.addEventListener('input',syncUploadDeals);
  uploadCategory?.addEventListener('change',syncUploadDeals);

  // Upload delegation is managed in Library; no second upload interface exists
  // on the Manuals viewer.
  async function loadManualsPublishers(){
    if(!state.canRestore||!manualsStaff||!manualsPublisherStatus)return;
    try{
      const data=await request('/api/uat/manuals/publishers');
      const staff=(data.staff||[]).filter(item=>String(item.role||'').toLowerCase()!=='owner');
      manualsStaff.innerHTML=staff.map(item=>`<option value="${Number(item.id)}">${esc(item.name)}${item.allowed?' (authorised)':''}</option>`).join('');
      const active=staff.filter(item=>item.allowed).map(item=>item.name);
      manualsPublisherStatus.textContent=active.length?'Authorised Manuals publishers: '+active.join(', '):'No delegated publishers. Owners already have upload rights.';
    }catch(error){manualsPublisherStatus.textContent=error.message;}
  }
  async function setManualsPublisher(allowed){
    if(!state.canRestore)return;
    const staffId=Number(manualsStaff?.value);
    if(!Number.isInteger(staffId)||staffId<1)return;
    const grant=document.querySelector('[data-library-manual-grant]');
    const revoke=document.querySelector('[data-library-manual-revoke]');
    if(grant)grant.disabled=true;
    if(revoke)revoke.disabled=true;
    try{
      await request('/api/uat/manuals/publishers',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({staffId,allowed})
      });
      await loadManualsPublishers();
    }catch(error){if(manualsPublisherStatus)manualsPublisherStatus.textContent=error.message;}
    finally{if(grant)grant.disabled=false;if(revoke)revoke.disabled=false;}
  }
  document.querySelector('[data-library-manual-grant]')?.addEventListener('click',()=>setManualsPublisher(true));
  document.querySelector('[data-library-manual-revoke]')?.addEventListener('click',()=>setManualsPublisher(false));

  app.addEventListener('click',event=>{
    const remove=event.target.closest('[data-library-delete]');
    if(remove){event.preventDefault();event.stopPropagation();deleteDocument(Number(remove.dataset.libraryDelete)).catch(error=>alert(error.message));return;}
    const star=event.target.closest('[data-library-star]');
    if(star){event.preventDefault();event.stopPropagation();toggleFavourite(Number(star.dataset.libraryStar)).catch(error=>alert(error.message));return;}
    const card=event.target.closest('[data-library-open]');
    if(card){
      const id=Number(card.dataset.libraryOpen);
      const doc=state.documents.find(item=>Number(item.id)===id);
      if(doc?.nativeLaunch&&['document','spreadsheet','presentation'].includes(doc.previewKind)){
        window.location.href=doc.nativeLaunch;
        return;
      }
      openDocument(id).catch(error=>alert(error.message));
      return;
    }
    const category=event.target.closest('[data-library-category]');
    if(category){setCategory(category.dataset.libraryCategory);return;}
  });

  filters.addEventListener('click',event=>{
    const button=event.target.closest('[data-library-type]');
    if(!button)return;
    filters.querySelectorAll('button').forEach(item=>item.classList.toggle('is-active',item===button));
    const type=button.dataset.libraryType;
    state.search='';
    searchInput.value='';
    if(type==='all'){setCategory('all');return;}
    const docs=state.documents.filter(doc=>doc.previewKind===type);
    const original=state.documents;
    state.documents=docs;state.category='all';render();state.documents=original;
  });

  let searchTimer;
  searchInput.addEventListener('input',()=>{
    clearTimeout(searchTimer);
    searchTimer=setTimeout(()=>{state.search=searchInput.value.trim();render();},120);
  });

  refreshButton.onclick=()=>load().catch(error=>alert(error.message));
  adminButton.onclick=()=>{
    if(state.category==='Deals'&&(state.canManage||state.canPublishDeals))uploadCategory.value='Deals';
    else if(state.category==='Manuals'&&state.canManageManuals)uploadCategory.value='Manuals';
    else if(!state.canManage&&!state.publicationCategories.includes(uploadCategory.value))
      uploadCategory.value=state.publicationCategories[0]||'';
    syncUploadDeals();
    adminDialog.showModal();
    if(state.canManage){renderAdminDocuments();loadSnapshots().catch(()=>{});}
  };
  viewer.querySelector('[data-viewer-close]').onclick=()=>viewer.close();
  viewerFavourite.onclick=()=>state.selected&&toggleFavourite(state.selected.id).catch(error=>alert(error.message));
  viewer.querySelector('[data-viewer-fullscreen]').onclick=()=>{
    const shell=viewer.querySelector('.library-viewer-shell');
    if(document.fullscreenElement)document.exitFullscreen?.();else shell.requestFullscreen?.();
  };
  document.querySelector('[data-admin-close]').onclick=()=>adminDialog.close();

  document.querySelectorAll('[data-admin-tab]').forEach(button=>button.onclick=()=>{
    document.querySelectorAll('[data-admin-tab]').forEach(item=>item.classList.toggle('is-active',item===button));
    document.querySelectorAll('[data-admin-panel]').forEach(panel=>panel.hidden=panel.dataset.adminPanel!==button.dataset.adminTab);
    if(button.dataset.adminTab==='snapshots'&&state.canManage)loadSnapshots().catch(error=>alert(error.message));
    if(button.dataset.adminTab==='manuals-publishers'&&state.canRestore)loadManualsPublishers();
    if(button.dataset.adminTab==='archive'&&state.canRestore)
      loadArchive().catch(error=>{archiveList.innerHTML='<div class="library-empty">'+esc(error.message)+'</div>';});
  });

  function renderSelectedFiles(){
    const files=[...(uploadFiles?.files||[])];
    if(!uploadFilesList)return;
    if(!files.length){uploadFilesList.innerHTML='';return;}
    uploadFilesList.innerHTML=files.map((file,index)=>`<span><b>${index+1}</b><strong>${esc(file.name)}</strong><small>${formatBytes(file.size)}</small></span>`).join('');
  }

  uploadFiles?.addEventListener('change',()=>{
    const files=[...(uploadFiles.files||[])];
    if(files.length>10){
      alert('Choose a maximum of 10 files at once.');
      uploadFiles.value='';
    }
    renderSelectedFiles();
  });

  uploadForm.onsubmit=async event=>{
    event.preventDefault();
    const status=uploadForm.querySelector('[data-upload-status]');
    const submit=uploadForm.querySelector('button[type="submit"]');
    const files=[...(uploadFiles?.files||[])];
    if(!files.length){status.textContent='Choose at least one file.';return;}
    if(files.length>10){status.textContent='Choose a maximum of 10 files.';return;}
    submit.disabled=true;status.textContent=`Uploading ${files.length} file${files.length===1?'':'s'}…`;
    try{
      const selectedCategory=uploadCategory.value;
      const form=new FormData(uploadForm);
      form.set('company_favourite',uploadFavourite.checked?'1':'0');
      if(!state.canManage&&selectedCategory.toLowerCase()!=='manuals'){
        form.set('access_level','all');
        form.set('library_publish_token',state.publishToken||'');
      }
      const result=await request('/api/uat/library/documents/batch',{method:'POST',body:form});
      uploadForm.reset();
      uploadCategory.value=selectedCategory;
      syncUploadDeals();
      renderSelectedFiles();
      status.textContent=`✓ Published ${result.count} file${result.count===1?'':'s'}`;
      await load();
      renderAdminDocuments();
    }catch(error){status.textContent=error.message;}
    finally{submit.disabled=false;}
  };

  archiveList?.addEventListener('click',async event=>{
    const restore=event.target.closest('[data-library-restore]');
    if(!restore||!state.canRestore)return;
    const id=Number(restore.dataset.libraryRestore);
    if(!window.confirm('Restore this archived file to the staff Library?'))return;
    restore.disabled=true;
    try{
      await request('/api/uat/library/documents/'+id+'/archive',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({status:'active',share_with_staff:true})
      });
      await load('active');
      await loadArchive();
    }catch(error){alert(error.message);}
    finally{restore.disabled=false;}
  });
  adminDocuments.addEventListener('click',async event=>{
    const remove=event.target.closest('[data-library-delete]');
    if(remove){await deleteDocument(Number(remove.dataset.libraryDelete)).catch(error=>alert(error.message));return;}
    const replace=event.target.closest('[data-admin-replace]');
    if(replace){
      const doc=state.documents.find(item=>Number(item.id)===Number(replace.dataset.adminReplace));
      if(!doc)return;
      replaceForm.reset();
      replaceForm.querySelector('[data-replace-id]').value=doc.id;
      replaceForm.querySelector('[data-replace-title]').textContent=doc.title;
      replaceDialog.showModal();
      return;
    }
    const archive=event.target.closest('[data-admin-archive]');
    if(archive){
      try{
        await request(`/api/uat/library/documents/${archive.dataset.adminArchive}/archive`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({status:archive.dataset.status})});
        await load('active');
        renderAdminDocuments();
      }catch(error){alert(error.message);}
      return;
    }
    const edit=event.target.closest('[data-admin-edit]');
    if(edit){
      const doc=state.documents.find(item=>Number(item.id)===Number(edit.dataset.adminEdit));
      if(!doc)return;
      const title=prompt('Document title',doc.title);if(title===null)return;
      const category=prompt('Category',doc.category);if(category===null)return;
      const description=prompt('Description',doc.description||'');if(description===null)return;
      try{
        await request(`/api/uat/library/documents/${doc.id}/meta`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
          title,category,description,access_level:doc.accessLevel,company_favourite:doc.companyFavourite?'1':'0'
        })});
        await load('active');
      }catch(error){alert(error.message);}
    }
  });

  document.querySelector('[data-replace-save]').onclick=async()=>{
    const status=replaceForm.querySelector('[data-replace-status]');
    const id=replaceForm.querySelector('[data-replace-id]').value;
    const file=replaceForm.querySelector('[name="file"]').files[0];
    if(!file){status.textContent='Choose a file.';return;}
    const form=new FormData();form.set('file',file);status.textContent='Uploading…';
    try{
      await request(`/api/uat/library/documents/${id}/version`,{method:'POST',body:form});
      status.textContent='✓ New version published';
      await load('active');
      setTimeout(()=>replaceDialog.close(),500);
    }catch(error){status.textContent=error.message;}
  };

  snapshotMonth.value=new Date().toISOString().slice(0,7);
  document.querySelector('[data-create-snapshot]').onclick=async event=>{
    const button=event.currentTarget;button.disabled=true;const old=button.textContent;button.textContent='Creating…';
    try{
      const data=await request('/api/uat/library/snapshots',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({month:snapshotMonth.value})});
      await loadSnapshots();
      if(confirm(`Snapshot created with ${data.documentCount} documents. Download it now?`))window.location.href=data.downloadUrl;
    }catch(error){alert(error.message);}
    finally{button.disabled=false;button.textContent=old;}
  };

  load().catch(error=>{
    grid.innerHTML=`<div class="library-empty"><strong>Could not load Library</strong><span>${esc(error.message)}</span></div>`;
  });
})();
