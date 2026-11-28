const {createHash}=require('node:crypto');
const required = config => config.SECURITY_HARDENING === true || config.MFA_MANDATORY === true || process.env.MFA_MANDATORY === 'true';
const rateLimitCleanupPools = new WeakSet();
class PgRateLimitStore {
 constructor(pool,prefix,{cleanupIntervalMs=15*60*1000}={}){
  this.pool=pool;this.prefix=prefix;this.localKeys=false;this.operations=0;this._cleanupTimer=null;
  // REM-078: Run expired-row cleanup on an unref'd background timer (zero DELETEs on hot increment() path)
  if(pool&&typeof pool.query==='function'&&!rateLimitCleanupPools.has(pool)&&cleanupIntervalMs>0){
   rateLimitCleanupPools.add(pool);
   this._cleanupTimer=setInterval(()=>{void this.cleanupExpired().catch(()=>{});},Math.max(60000,cleanupIntervalMs));
   this._cleanupTimer.unref?.();
  }
 }
 init(options){this.windowMs=options.windowMs;}
 key(value){return this.prefix+':'+createHash('sha256').update(String(value)).digest('hex');}
 async cleanupExpired(){
  if(!this.pool||typeof this.pool.query!=='function')return 0;
  const res=await this.pool.query("DELETE FROM security_rate_limits WHERE key IN (SELECT key FROM security_rate_limits WHERE expires_at<now()-interval '1 day' LIMIT 500)");
  return Number(res?.rowCount||0);
 }
 stop(){if(this._cleanupTimer){clearInterval(this._cleanupTimer);this._cleanupTimer=null;}if(this.pool)rateLimitCleanupPools.delete(this.pool);}
 async increment(value){
  this.operations++;
  const row=(await this.pool.query(`INSERT INTO security_rate_limits(key,hits,expires_at) VALUES($1,1,now()+$2*interval '1 millisecond') ON CONFLICT(key) DO UPDATE SET hits=CASE WHEN security_rate_limits.expires_at<=now() THEN 1 ELSE security_rate_limits.hits+1 END,expires_at=CASE WHEN security_rate_limits.expires_at<=now() THEN now()+$2*interval '1 millisecond' ELSE security_rate_limits.expires_at END RETURNING hits,expires_at`,[this.key(value),this.windowMs])).rows?.[0];
  if(!row)return {totalHits:1,resetTime:new Date(Date.now()+(this.windowMs||60000))};
  return {totalHits:row.hits,resetTime:new Date(row.expires_at)};
 }
 async decrement(value){await this.pool.query('UPDATE security_rate_limits SET hits=GREATEST(0,hits-1) WHERE key=$1',[this.key(value)]);}
 async resetKey(value){await this.pool.query('DELETE FROM security_rate_limits WHERE key=$1',[this.key(value)]);}
}
const sharedStore=(pool,config,prefix)=>pool&&typeof pool.query==='function'&&(required(config)||config?.NODE_ENV==='production'||process.env.NODE_ENV==='production'||Number(process.env.CLUSTER_WORKERS)>1)?{store:new PgRateLimitStore(pool,prefix)}:{};
async function enrollment(config,req,principal){if(!principal||!required(config))return false;const key=principal.source==='bootstrap'?'owner':'staff:'+principal.id;return (await config.accountSecurity.settings(key)).method==='off';}
module.exports={required,PgRateLimitStore,sharedStore,enrollment};
