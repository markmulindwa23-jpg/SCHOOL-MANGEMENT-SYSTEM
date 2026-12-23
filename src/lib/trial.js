export const TRIAL_ENDED = 'Your 1-week free trial has ended. Your records are saved. To keep using the system, pay the monthly fee. Contact markmulindwa23@gmail.com.';

// Checked on every request, so access stops on time without waiting for the daily job.
export async function trialEnded(db, schoolId) {
  const r = await db.prepare(
    `SELECT p.billing_period AS period, s.status, s.expires_on < date('now') AS past
     FROM subscriptions s JOIN subscription_plans p ON p.id=s.plan_id WHERE s.school_id=? ORDER BY s.id DESC LIMIT 1`).bind(schoolId).first();
  return !!r && r.period === 'trial' && r.status !== 'active' && !!r.past;
}
