'use strict';
const cohortLineScope=require('./tk2m-cohort-line-scope');
// Delegated summary contains only operational aggregates, never private
// message/task titles, approval requests, identity evidence or agent data.
const db=require('../config/db');
async function renderDelegatedCommand(req,res){
  const open="('open','follow_up','waiting_customer','waiting_network','waiting_supplier')";
  const [[stats]]=await db.query(`SELECT
    (SELECT COUNT(*) FROM inquiries WHERE status IN ${open}) open_inquiries,
    (SELECT COUNT(*) FROM inquiries WHERE status IN ${open} AND follow_up_at<NOW()) overdue_inquiries,
    (SELECT COUNT(*) FROM inquiries WHERE status IN ${open} AND DATE(follow_up_at)=CURRENT_DATE()) due_today,
    (SELECT COUNT(*) FROM inquiries WHERE status IN ${open} AND COALESCE(assigned_staff_id,staff_id) IS NULL) unassigned_work,
    (SELECT COUNT(*) FROM crm_v_master_actionable_upgrades WHERE next_upgrade_date=CURRENT_DATE()) upgrades_today,
    (SELECT COUNT(*) FROM crm_v_master_actionable_upgrades WHERE next_upgrade_date<CURRENT_DATE()) overdue_upgrades,
    (SELECT COUNT(DISTINCT COALESCE(NULLIF(id_number,''),CONCAT('client:',id))) FROM clients WHERE is_active=1 AND birthday IS NOT NULL AND MONTH(birthday)=MONTH(CURRENT_DATE()) AND DAY(birthday)=DAY(CURRENT_DATE())) birthdays_today,
    (SELECT COUNT(*) FROM clients WHERE is_active=1 AND DATE(created_at)=CURRENT_DATE() AND lifecycle_status='prospect') walkins_today,
    (SELECT COUNT(*) FROM clients c WHERE c.is_active=1 AND NOT EXISTS(SELECT 1 FROM client_assignments a WHERE a.is_active=1 AND (a.client_id=c.id OR (a.account_number<>'' AND a.account_number=c.account_number AND ${cohortLineScope.fallbackGuard('a')})))) unassigned_clients,
    (SELECT COUNT(*) FROM fixed_services WHERE service_status='active') active_fixed_services,
    (SELECT COUNT(*) FROM fixed_accounts WHERE assigned_staff_id IS NULL AND account_status='active') unassigned_fixed_accounts`);
  res.set('Cache-Control','private, no-store');
  return res.render('command-centre',{title:'Shop Command Centre',delegatedCommand:true,stats:stats||{}});
}
module.exports={renderDelegatedCommand};
