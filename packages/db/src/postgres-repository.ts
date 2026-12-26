import type { MissionRepository } from "./repository.js";
import { hashJsonPayload } from "./payload-hash.js";
import { assertJsonValue, validateMissionInput, type ApprovalRecord, type ClaimedTask, type CreateMissionInput, type JsonValue, type MissionAggregate, type MissionEvent, type PersistedMission, type PersistedTask, type TaskLeaseHeartbeat } from "./types.js";

export interface SqlResult<Row>{rows:Row[]}
export interface SqlConnection{query<Row=Record<string,unknown>>(sql:string,params?:readonly unknown[]):Promise<SqlResult<Row>>}
export interface TransactionalSqlExecutor extends SqlConnection{transaction<T>(work:(connection:SqlConnection)=>Promise<T>):Promise<T>}
type M={id:string;user_id:string;goal:string;status:PersistedMission["status"];version:number|string;metadata:Record<string,JsonValue>;created_at:Date|string;updated_at:Date|string};
type T={id:string;mission_id:string;task_key:string;title:string;task_type:string;payload:Record<string,JsonValue>;payload_hash:string|null;depends_on:string[];requires_approval:boolean;status:PersistedTask["status"];attempts:number;max_attempts:number;output:JsonValue|null;error:string|null;available_at:Date|string;created_at:Date|string;updated_at:Date|string;lease_owner:string|null;lease_expires_at:Date|string|null;heartbeat_at:Date|string|null;lease_generation:number|string};
type E={id:string;mission_id:string;task_id:string|null;event_type:string;payload:Record<string,JsonValue>;created_at:Date|string};
type A={id:string;mission_id:string;task_id:string;user_id:string;requested_payload_hash:string;status:ApprovalRecord["status"];decision_reason:string|null;approved_by:string|null;expires_at:Date|string|null;decided_at:Date|string|null;created_at:Date|string};
const iso=(v:Date|string)=>v instanceof Date?v.toISOString():new Date(v).toISOString();
const mapM=(r:M):PersistedMission=>({id:r.id,userId:r.user_id,goal:r.goal,status:r.status,version:Number(r.version),metadata:r.metadata,createdAt:iso(r.created_at),updatedAt:iso(r.updated_at)});
const mapT=(r:T):PersistedTask=>({id:r.id,missionId:r.mission_id,key:r.task_key,title:r.title,taskType:r.task_type,payload:r.payload,dependsOn:r.depends_on,requiresApproval:r.requires_approval,status:r.status,attempts:r.attempts,maxAttempts:r.max_attempts,...(r.output===null?{}:{output:r.output}),...(r.error===null?{}:{error:r.error}),availableAt:iso(r.available_at),createdAt:iso(r.created_at),updatedAt:iso(r.updated_at)});
const mapE=(r:E):MissionEvent=>({id:r.id,missionId:r.mission_id,...(r.task_id===null?{}:{taskId:r.task_id}),eventType:r.event_type,payload:r.payload,createdAt:iso(r.created_at)});
const mapA=(r:A):ApprovalRecord=>({id:r.id,missionId:r.mission_id,taskId:r.task_id,userId:r.user_id,requestedPayloadHash:r.requested_payload_hash,status:r.status,...(r.decision_reason===null?{}:{decisionReason:r.decision_reason}),...(r.approved_by===null?{}:{approvedBy:r.approved_by}),...(r.expires_at===null?{}:{expiresAt:iso(r.expires_at)}),...(r.decided_at===null?{}:{decidedAt:iso(r.decided_at)}),createdAt:iso(r.created_at)});
const MC="id,user_id,goal,status,version,metadata,created_at,updated_at",TC="id,mission_id,task_key,title,task_type,payload,payload_hash,depends_on,requires_approval,status,attempts,max_attempts,output,error,available_at,created_at,updated_at,lease_owner,lease_expires_at,heartbeat_at,lease_generation",EC="id,mission_id,task_id,event_type,payload,created_at",AC="id,mission_id,task_id,user_id,requested_payload_hash,status,decision_reason,approved_by,expires_at,decided_at,created_at";
function one<R>(rows:R[],error:string):R{if(!rows[0])throw new Error(error);return rows[0]}
function validateLeaseInput(workerId:string,seconds:number):void{
 if(!workerId.trim()||workerId.length>128)throw new TypeError("workerId must contain 1 to 128 characters");
 if(!Number.isInteger(seconds)||seconds<5||seconds>3600)throw new TypeError("leaseDurationSeconds must be an integer from 5 to 3600");
}
function mapClaimed(r:T,workerId:string):ClaimedTask{
 if(!r.lease_expires_at||!r.heartbeat_at)throw new Error("Claimed task is missing lease metadata");
 return{task:mapT(r),workerId,leaseExpiresAt:iso(r.lease_expires_at),heartbeatAt:iso(r.heartbeat_at),leaseGeneration:Number(r.lease_generation),idempotencyKey:r.id};
}
export class TaskLeaseLostError extends Error{
 constructor(){super("Task lease lost: worker no longer owns the current unexpired lease");this.name="TaskLeaseLostError"}
}


async function reconcileMission(tx:SqlConnection,missionId:string):Promise<void>{
 const r=await tx.query<{id:string;status:PersistedMission["status"];version:number|string}>(`with derived as (
  select case
   when exists(select 1 from nexus.tasks where mission_id=$1 and status='failed')
    then 'failed'
   when exists(select 1 from nexus.tasks where mission_id=$1)
    and not exists(select 1 from nexus.tasks where mission_id=$1 and status<>'completed')
    then 'completed'
   else null
  end as status
 )
 update nexus.missions m
 set status=derived.status,version=m.version+1,updated_at=now()
 from derived
 where m.id=$1 and derived.status is not null
  and m.status not in ('completed','failed','cancelled')
 returning m.id,m.status,m.version`,[missionId]);
 const mission=r.rows[0];
 if(mission)await tx.query(`insert into nexus.mission_events (mission_id,event_type,payload)
  values ($1,'mission.reconciled',$2)`,[mission.id,{status:mission.status,version:Number(mission.version)}]);
}

/** PostgreSQL implementation. Inject a trusted server-side parameterized SQL client. */
export class PostgresMissionRepository implements MissionRepository{
 constructor(private readonly db:TransactionalSqlExecutor){}
 async createMission(i:CreateMissionInput):Promise<MissionAggregate>{
  validateMissionInput(i);
  return this.db.transaction(async tx=>{
   const cols=i.id?"id,user_id,goal,metadata":"user_id,goal,metadata",vals=i.id?"$1,$2,$3,$4":"$1,$2,$3",params=i.id?[i.id,i.userId,i.goal,i.metadata??{}]:[i.userId,i.goal,i.metadata??{}];
   const m=one((await tx.query<M>(`insert into nexus.missions (${cols}) values (${vals}) returning ${MC}`,params)).rows,"Mission insert returned no row");
   const tasks:PersistedTask[]=[];
   for(const t of i.tasks){const r=one((await tx.query<T>(`insert into nexus.tasks (mission_id,task_key,title,task_type,payload,payload_hash,depends_on,requires_approval,max_attempts) values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning ${TC}`,[m.id,t.key,t.title,t.taskType,t.payload,hashJsonPayload(t.payload),t.dependsOn,t.requiresApproval,t.maxAttempts])).rows,"Task insert returned no row");tasks.push(mapT(r))}
   const e=one((await tx.query<E>(`insert into nexus.mission_events (mission_id,event_type,payload) values ($1,'mission.created',$2) returning ${EC}`,[m.id,{goal:i.goal,taskCount:tasks.length}])).rows,"Initial event insert returned no row");
   return{mission:mapM(m),tasks,events:[mapE(e)],approvals:[]};
  });
 }
 async cancelMission(i:{missionId:string;userId:string}):Promise<PersistedMission>{
  return this.db.transaction(async tx=>{
   const mission=one((await tx.query<M>(`update nexus.missions
    set status='cancelled',version=version+1,updated_at=now()
    where id=$1 and user_id=$2 and status not in ('completed','failed','cancelled')
    returning ${MC}`,[i.missionId,i.userId])).rows,"Mission cancellation conflict: not found, not owned, or already terminal");
   const tasks=await tx.query<T>(`update nexus.tasks
    set status='cancelled',error=coalesce(error,'Mission cancelled by owner.'),
        lease_owner=null,lease_expires_at=null,heartbeat_at=null,
        completed_at=now(),updated_at=now()
    where mission_id=$1 and status in ('pending','running','retry_wait','waiting_approval')
    returning ${TC}`,[i.missionId]);
   await tx.query(`insert into nexus.mission_events (mission_id,event_type,payload)
    values ($1,'mission.cancelled',$2)`,[i.missionId,{userId:i.userId,version:Number(mission.version),cancelledTaskCount:tasks.rows.length}]);
   for(const task of tasks.rows){
    await tx.query(`insert into nexus.mission_events (mission_id,task_id,event_type,payload)
     values ($1,$2,'task.cancelled',$3)`,[i.missionId,task.id,{reason:"mission_cancelled"}]);
   }
   return mapM(mission);
  });
 }
 async getMission(missionId:string,userId:string):Promise<MissionAggregate|null>{
  return this.db.transaction(async tx=>{
   const m=(await tx.query<M>(`select ${MC} from nexus.missions where id=$1 and user_id=$2`,[missionId,userId])).rows[0];if(!m)return null;
   const ts=await tx.query<T>(`select ${TC} from nexus.tasks where mission_id=$1 order by created_at,id`,[missionId]);
   const es=await tx.query<E>(`select ${EC} from nexus.mission_events where mission_id=$1 order by created_at,id`,[missionId]);
   const as=await tx.query<A>(`select ${AC} from nexus.approvals where mission_id=$1 and user_id=$2 order by created_at,id`,[missionId,userId]);
   return{mission:mapM(m),tasks:ts.rows.map(mapT),events:es.rows.map(mapE),approvals:as.rows.map(mapA)};
  });
 }
 async appendEvent(i:{missionId:string;taskId?:string;eventType:string;payload?:Record<string,JsonValue>}):Promise<MissionEvent>{
  if(!i.eventType.trim())throw new TypeError("eventType is required");
  const r=one((await this.db.query<E>(`insert into nexus.mission_events (mission_id,task_id,event_type,payload) values ($1,$2,$3,$4) returning ${EC}`,[i.missionId,i.taskId??null,i.eventType,i.payload??{}])).rows,"Event insert returned no row");return mapE(r);
 }
 async transitionMission(i:{missionId:string;expectedVersion:number;status:PersistedMission["status"]}):Promise<PersistedMission>{
  return this.db.transaction(async tx=>{
   const r=one((await tx.query<M>(`update nexus.missions set status=$3,version=version+1,updated_at=now() where id=$1 and version=$2 returning ${MC}`,[i.missionId,i.expectedVersion,i.status])).rows,"Mission transition conflict: missing mission or stale version");
   await tx.query(`insert into nexus.mission_events (mission_id,event_type,payload) values ($1,'mission.status_changed',$2)`,[i.missionId,{status:i.status,version:Number(r.version)}]);
   return mapM(r);
  });
 }
 async transitionTask(i:{taskId:string;expectedStatus:PersistedTask["status"];status:PersistedTask["status"];attempts?:number;output?:JsonValue;error?:string|null;availableAt?:string}):Promise<PersistedTask>{
  return this.db.transaction(async tx=>{
   const r=one((await tx.query<T>(`update nexus.tasks set status=$3,attempts=coalesce($4,attempts),output=case when $5 then $6::jsonb else output end,error=case when $7 then $8 else error end,available_at=coalesce($9::timestamptz,available_at),updated_at=now() where id=$1 and status=$2 returning ${TC}`,[i.taskId,i.expectedStatus,i.status,i.attempts,i.output!==undefined,i.output===undefined?null:JSON.stringify(i.output),i.error!==undefined,i.error??null,i.availableAt??null])).rows,"Task transition conflict: missing task or stale status");
   await tx.query(`insert into nexus.mission_events (mission_id,task_id,event_type,payload) values ($1,$2,'task.status_changed',$3)`,[r.mission_id,r.id,{status:i.status,attempts:r.attempts}]);
   return mapT(r);
  });
 }

 async claimNextTask(i:{workerId:string;leaseDurationSeconds:number}):Promise<ClaimedTask|null>{
  validateLeaseInput(i.workerId,i.leaseDurationSeconds);
  return this.db.transaction(async tx=>{
   // An expired final attempt is terminal; record it before looking for new work.
   const expired=await tx.query<{mission_id:string}>(`with expired as (
    update nexus.tasks
    set status='failed',error=coalesce(error,'Worker lease expired after retry budget was exhausted.'),
        lease_owner=null,lease_expires_at=null,heartbeat_at=null,completed_at=now(),updated_at=now()
    where status='running' and lease_expires_at<=now() and attempts>=max_attempts
      and not exists (select 1 from nexus.task_actions a where a.task_id=nexus.tasks.id and a.status='unknown')
    returning id,mission_id,attempts
   )
   insert into nexus.mission_events (mission_id,task_id,event_type,payload)
   select mission_id,id,'task.lease_expired_exhausted',
          jsonb_build_object('attempts',attempts)
   from expired returning mission_id`);
   for(const row of expired.rows)await reconcileMission(tx,row.mission_id);
   const r=(await tx.query<T>(`with candidate as (
    select t.id
    from nexus.tasks t
    join nexus.missions m on m.id=t.mission_id
    where m.status in ('pending','running')
      -- A task marked as approval-required is never claimable until its
      -- owner has approved the matching task and that approval is still valid.
      and (
        not t.requires_approval
        or exists (
          select 1
          from nexus.approvals approval
          where approval.task_id=t.id
            and approval.mission_id=t.mission_id
            and approval.user_id=m.user_id
            and approval.status='approved'
            and t.payload_hash is not null
            and approval.requested_payload_hash=t.payload_hash
            and (approval.expires_at is null or approval.expires_at>now())
        )
      )
      and not exists (select 1 from nexus.task_actions a where a.task_id=t.id and a.status='unknown')
      and (
        (t.status in ('pending','retry_wait') and t.available_at<=now())
        or (t.status='running' and t.lease_expires_at<=now() and t.attempts<t.max_attempts)
      )
      and not exists (
        select 1
        from unnest(t.depends_on) as dep(task_key)
        left join nexus.tasks dependency
          on dependency.mission_id=t.mission_id and dependency.task_key=dep.task_key
        where dependency.status is distinct from 'completed'
      )
    order by t.available_at,t.created_at,t.id
    for update of t skip locked
    limit 1
   ), claimed as (
    update nexus.tasks t
    set status='running',attempts=t.attempts+1,lease_owner=$1,
        lease_expires_at=now()+($2::integer*interval '1 second'),
        heartbeat_at=now(),lease_generation=t.lease_generation+1,
        started_at=coalesce(t.started_at,now()),completed_at=null,error=null,updated_at=now()
    from candidate c
    where t.id=c.id
    returning t.*
   )
   select ${TC} from claimed`,[i.workerId,i.leaseDurationSeconds])).rows[0];
   if(!r)return null;
   await tx.query(`insert into nexus.mission_events (mission_id,task_id,event_type,payload)
    values ($1,$2,'task.claimed',$3)`,[r.mission_id,r.id,{workerId:i.workerId,attempts:r.attempts,leaseGeneration:Number(r.lease_generation),leaseExpiresAt:iso(r.lease_expires_at!)}]);
   const m=(await tx.query<{id:string;version:number|string}>(`update nexus.missions set status='running',version=version+1,updated_at=now()
    where id=$1 and status='pending' returning id,version`,[r.mission_id])).rows[0];
   if(m)await tx.query(`insert into nexus.mission_events (mission_id,event_type,payload) values ($1,'mission.status_changed',$2)`,[m.id,{status:'running',version:Number(m.version)}]);
   return mapClaimed(r,i.workerId);
  });
 }
 async heartbeatTask(i:{taskId:string;workerId:string;leaseGeneration:number;leaseDurationSeconds:number}):Promise<TaskLeaseHeartbeat>{
  validateLeaseInput(i.workerId,i.leaseDurationSeconds);
  if(!Number.isInteger(i.leaseGeneration)||i.leaseGeneration<1)throw new TypeError("leaseGeneration must be a positive integer");
  const r=one((await this.db.query<{id:string;lease_owner:string;lease_expires_at:Date|string;heartbeat_at:Date|string;lease_generation:number|string}>(`update nexus.tasks
   set lease_expires_at=now()+($4::integer*interval '1 second'),heartbeat_at=now(),updated_at=now()
   where id=$1 and status='running' and lease_owner=$2 and lease_generation=$3 and lease_expires_at>now()
   returning id,lease_owner,lease_expires_at,heartbeat_at,lease_generation`,[i.taskId,i.workerId,i.leaseGeneration,i.leaseDurationSeconds])).rows,"Task lease lost");
  return{taskId:r.id,workerId:r.lease_owner,leaseExpiresAt:iso(r.lease_expires_at),heartbeatAt:iso(r.heartbeat_at),leaseGeneration:Number(r.lease_generation)};
 }
 async completeClaimedTask(i:{taskId:string;workerId:string;leaseGeneration:number;output:JsonValue}):Promise<PersistedTask>{
  assertJsonValue(i.output,"output");
  if(!i.workerId.trim()||!Number.isInteger(i.leaseGeneration)||i.leaseGeneration<1)throw new TypeError("A valid workerId and leaseGeneration are required");
  return this.db.transaction(async tx=>{
   const r= (await tx.query<T>(`update nexus.tasks set status='completed',output=$4::jsonb,error=null,
    lease_owner=null,lease_expires_at=null,heartbeat_at=null,completed_at=now(),updated_at=now()
    where id=$1 and status='running' and lease_owner=$2 and lease_generation=$3 and lease_expires_at>now()
    returning ${TC}`,[i.taskId,i.workerId,i.leaseGeneration,JSON.stringify(i.output)])).rows[0];
   if(!r)throw new TaskLeaseLostError();
   await tx.query(`insert into nexus.mission_events (mission_id,task_id,event_type,payload) values ($1,$2,'task.completed',$3)`,[r.mission_id,r.id,{workerId:i.workerId,leaseGeneration:i.leaseGeneration,attempts:r.attempts}]);
   await reconcileMission(tx,r.mission_id);
   return mapT(r);
  });
 }
 async failClaimedTask(i:{taskId:string;workerId:string;leaseGeneration:number;error:string;retryable?:boolean;retryDelaySeconds?:number}):Promise<PersistedTask>{
  const delay=i.retryDelaySeconds??0;
  const retryable=i.retryable??true;
  if(!i.workerId.trim()||!Number.isInteger(i.leaseGeneration)||i.leaseGeneration<1)throw new TypeError("A valid workerId and leaseGeneration are required");
  if(!i.error.trim())throw new TypeError("error is required");
  if(typeof retryable!=="boolean")throw new TypeError("retryable must be a boolean");
  if(!Number.isInteger(delay)||delay<0||delay>86400)throw new TypeError("retryDelaySeconds must be an integer from 0 to 86400");
  return this.db.transaction(async tx=>{
   const r=(await tx.query<T>(`update nexus.tasks set
    status=case when $6::boolean and attempts<max_attempts then 'retry_wait' else 'failed' end,
    error=$4,available_at=case when $6::boolean and attempts<max_attempts then now()+($5::integer*interval '1 second') else available_at end,
    lease_owner=null,lease_expires_at=null,heartbeat_at=null,
    completed_at=case when $6::boolean and attempts<max_attempts then null else now() end,updated_at=now()
    where id=$1 and status='running' and lease_owner=$2 and lease_generation=$3 and lease_expires_at>now()
    returning ${TC}`,[i.taskId,i.workerId,i.leaseGeneration,i.error,delay,retryable])).rows[0];
   if(!r)throw new TaskLeaseLostError();
   const event=r.status==="retry_wait"?"task.retry_scheduled":"task.failed";
   await tx.query(`insert into nexus.mission_events (mission_id,task_id,event_type,payload) values ($1,$2,$3,$4)`,[r.mission_id,r.id,event,{workerId:i.workerId,leaseGeneration:i.leaseGeneration,attempts:r.attempts,error:i.error,availableAt:iso(r.available_at)}]);
   await reconcileMission(tx,r.mission_id);
   return mapT(r);
  });
 }
 async requestApproval(i:{missionId:string;taskId:string;userId:string;expiresAt?:string}):Promise<ApprovalRecord>{
  return this.db.transaction(async tx=>{
   const target=one((await tx.query<{task_id:string;mission_id:string;user_id:string;requires_approval:boolean;task_status:PersistedTask["status"];mission_status:PersistedMission["status"];payload_hash:string|null}>(`select t.id as task_id,t.mission_id,m.user_id,t.requires_approval,t.status as task_status,m.status as mission_status,t.payload_hash
    from nexus.tasks t join nexus.missions m on m.id=t.mission_id
    where t.id=$2 and t.mission_id=$1 and m.user_id=$3
    for update of t,m`,[i.missionId,i.taskId,i.userId])).rows,"Approval request rejected: task, mission, and owner must match");
   if(!target.requires_approval||target.task_status!=="pending"||!["pending","running"].includes(target.mission_status)||!target.payload_hash)
    throw new Error("Approval request rejected: task is not eligible for approval");
   const task=one((await tx.query<T>(`update nexus.tasks set status='waiting_approval',updated_at=now()
    where id=$1 and status='pending' returning ${TC}`,[i.taskId])).rows,"Approval request conflict: task is no longer pending");
   const mission=one((await tx.query<M>(`update nexus.missions set status='waiting_approval',version=version+1,updated_at=now()
    where id=$1 and status in ('pending','running') returning ${MC}`,[i.missionId])).rows,"Approval request conflict: mission cannot pause");
   const approval=one((await tx.query<A>(`insert into nexus.approvals (mission_id,task_id,user_id,requested_payload_hash,expires_at)
    values ($1,$2,$3,$4,$5) returning ${AC}`,[i.missionId,i.taskId,i.userId,target.payload_hash,i.expiresAt??null])).rows,"Approval request insert returned no row");
   await tx.query(`insert into nexus.mission_events (mission_id,event_type,payload) values ($1,'mission.status_changed',$2)`,[i.missionId,{status:mission.status,version:Number(mission.version)}]);
   await tx.query(`insert into nexus.mission_events (mission_id,task_id,event_type,payload) values ($1,$2,'task.status_changed',$3)`,[i.missionId,task.id,{status:task.status}]);
   await tx.query(`insert into nexus.mission_events (mission_id,task_id,event_type,payload) values ($1,$2,'approval.requested',$3)`,[i.missionId,i.taskId,{approvalId:approval.id,requestedPayloadHash:target.payload_hash,expiresAt:i.expiresAt??null}]);
   return mapA(approval);
  });
 }
 async createApproval(i:{missionId:string;taskId:string;userId:string;requestedPayloadHash:string;expiresAt?:string}):Promise<ApprovalRecord>{
  if(!/^[a-f0-9]{64}$/.test(i.requestedPayloadHash))throw new TypeError("requestedPayloadHash must be a lowercase SHA-256 digest");
  return this.db.transaction(async tx=>{
   const r=one((await tx.query<A>(`insert into nexus.approvals (mission_id,task_id,user_id,requested_payload_hash,expires_at) select $1,$2,$3,$4,$5 where exists(select 1 from nexus.tasks t join nexus.missions m on m.id=t.mission_id where t.id=$2 and t.mission_id=$1 and m.user_id=$3 and t.payload_hash=$4) returning ${AC}`,[i.missionId,i.taskId,i.userId,i.requestedPayloadHash,i.expiresAt??null])).rows,"Approval rejected: task, mission, and owner must match");
   await tx.query(`insert into nexus.mission_events (mission_id,task_id,event_type,payload) values ($1,$2,'approval.requested',$3)`,[i.missionId,i.taskId,{approvalId:r.id,requestedPayloadHash:i.requestedPayloadHash,expiresAt:i.expiresAt??null}]);
   return mapA(r);
  });
 }
 async decideApproval(i:{approvalId:string;userId:string;decision:"approved"|"rejected";reason?:string;expectedStatus:"pending"}):Promise<ApprovalRecord>{
  return this.db.transaction(async tx=>{
   const r=one((await tx.query<A>(`update nexus.approvals set status=$3,decision_reason=$4,approved_by=$2,decided_at=now() where id=$1 and user_id=$2 and status=$5 and (expires_at is null or expires_at>now()) returning ${AC}`,[i.approvalId,i.userId,i.decision,i.reason??null,i.expectedStatus])).rows,"Approval decision conflict: not pending, expired, or not owned");
   // A decision only resumes the exact task that was waiting for this approval.
   // Rejected work is terminal and can never be claimed by a worker.
   const nextTaskStatus = i.decision === "approved" ? "pending" : "failed";
   const mission = one((await tx.query<M>(`update nexus.missions set status=$2,version=version+1,updated_at=now() where id=$1 and status='waiting_approval' returning ${MC}`,[r.mission_id,i.decision === "approved" ? "running" : "failed"])).rows,"Approval decision conflict: mission is not waiting for approval");
   const task = one((await tx.query<T>(`update nexus.tasks set status=$2,error=$3,available_at=now(),completed_at=case when $2='failed' then now() else null end,updated_at=now() where id=$1 and status='waiting_approval' returning ${TC}`,[r.task_id,nextTaskStatus,i.decision === "rejected" ? (i.reason ?? "Approval rejected.") : null])).rows,"Approval decision conflict: task is not waiting for approval");
   await tx.query(`insert into nexus.mission_events (mission_id,event_type,payload) values ($1,'mission.status_changed',$2)`,[r.mission_id,{status:mission.status,version:Number(mission.version)}]);
   await tx.query(`insert into nexus.mission_events (mission_id,task_id,event_type,payload) values ($1,$2,'task.status_changed',$3)`,[r.mission_id,task.id,{status:task.status,approvalId:r.id}]);
   await tx.query(`insert into nexus.mission_events (mission_id,task_id,event_type,payload) values ($1,$2,$3,$4)`,[r.mission_id,r.task_id,`approval.${i.decision}`,{approvalId:r.id,reason:i.reason??null}]);
   return mapA(r);
  });
 }
}
