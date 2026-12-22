import type { MissionRepository } from "./repository.js";
import { validateMissionInput, type ApprovalRecord, type CreateMissionInput, type JsonValue, type MissionAggregate, type MissionEvent, type PersistedMission, type PersistedTask } from "./types.js";

export interface SqlResult<Row>{rows:Row[]}
export interface SqlConnection{query<Row=Record<string,unknown>>(sql:string,params?:readonly unknown[]):Promise<SqlResult<Row>>}
export interface TransactionalSqlExecutor extends SqlConnection{transaction<T>(work:(connection:SqlConnection)=>Promise<T>):Promise<T>}
type M={id:string;user_id:string;goal:string;status:PersistedMission["status"];version:number|string;metadata:Record<string,JsonValue>;created_at:Date|string;updated_at:Date|string};
type T={id:string;mission_id:string;task_key:string;title:string;task_type:string;payload:Record<string,JsonValue>;depends_on:string[];requires_approval:boolean;status:PersistedTask["status"];attempts:number;max_attempts:number;output:JsonValue|null;error:string|null;available_at:Date|string;created_at:Date|string;updated_at:Date|string};
type E={id:string;mission_id:string;task_id:string|null;event_type:string;payload:Record<string,JsonValue>;created_at:Date|string};
type A={id:string;mission_id:string;task_id:string;user_id:string;requested_payload_hash:string;status:ApprovalRecord["status"];decision_reason:string|null;approved_by:string|null;expires_at:Date|string|null;decided_at:Date|string|null;created_at:Date|string};
const iso=(v:Date|string)=>v instanceof Date?v.toISOString():new Date(v).toISOString();
const mapM=(r:M):PersistedMission=>({id:r.id,userId:r.user_id,goal:r.goal,status:r.status,version:Number(r.version),metadata:r.metadata,createdAt:iso(r.created_at),updatedAt:iso(r.updated_at)});
const mapT=(r:T):PersistedTask=>({id:r.id,missionId:r.mission_id,key:r.task_key,title:r.title,taskType:r.task_type,payload:r.payload,dependsOn:r.depends_on,requiresApproval:r.requires_approval,status:r.status,attempts:r.attempts,maxAttempts:r.max_attempts,...(r.output===null?{}:{output:r.output}),...(r.error===null?{}:{error:r.error}),availableAt:iso(r.available_at),createdAt:iso(r.created_at),updatedAt:iso(r.updated_at)});
const mapE=(r:E):MissionEvent=>({id:r.id,missionId:r.mission_id,...(r.task_id===null?{}:{taskId:r.task_id}),eventType:r.event_type,payload:r.payload,createdAt:iso(r.created_at)});
const mapA=(r:A):ApprovalRecord=>({id:r.id,missionId:r.mission_id,taskId:r.task_id,userId:r.user_id,requestedPayloadHash:r.requested_payload_hash,status:r.status,...(r.decision_reason===null?{}:{decisionReason:r.decision_reason}),...(r.approved_by===null?{}:{approvedBy:r.approved_by}),...(r.expires_at===null?{}:{expiresAt:iso(r.expires_at)}),...(r.decided_at===null?{}:{decidedAt:iso(r.decided_at)}),createdAt:iso(r.created_at)});
const MC="id,user_id,goal,status,version,metadata,created_at,updated_at",TC="id,mission_id,task_key,title,task_type,payload,depends_on,requires_approval,status,attempts,max_attempts,output,error,available_at,created_at,updated_at",EC="id,mission_id,task_id,event_type,payload,created_at",AC="id,mission_id,task_id,user_id,requested_payload_hash,status,decision_reason,approved_by,expires_at,decided_at,created_at";
function one<R>(rows:R[],error:string):R{if(!rows[0])throw new Error(error);return rows[0]}

/** PostgreSQL implementation. Inject a trusted server-side parameterized SQL client. */
export class PostgresMissionRepository implements MissionRepository{
 constructor(private readonly db:TransactionalSqlExecutor){}
 async createMission(i:CreateMissionInput):Promise<MissionAggregate>{
  validateMissionInput(i);
  return this.db.transaction(async tx=>{
   const cols=i.id?"id,user_id,goal,metadata":"user_id,goal,metadata",vals=i.id?"$1,$2,$3,$4":"$1,$2,$3",params=i.id?[i.id,i.userId,i.goal,i.metadata??{}]:[i.userId,i.goal,i.metadata??{}];
   const m=one((await tx.query<M>(`insert into nexus.missions (${cols}) values (${vals}) returning ${MC}`,params)).rows,"Mission insert returned no row");
   const tasks:PersistedTask[]=[];
   for(const t of i.tasks){const r=one((await tx.query<T>(`insert into nexus.tasks (mission_id,task_key,title,task_type,payload,depends_on,requires_approval,max_attempts) values ($1,$2,$3,$4,$5,$6,$7,$8) returning ${TC}`,[m.id,t.key,t.title,t.taskType,t.payload,t.dependsOn,t.requiresApproval,t.maxAttempts])).rows,"Task insert returned no row");tasks.push(mapT(r))}
   const e=one((await tx.query<E>(`insert into nexus.mission_events (mission_id,event_type,payload) values ($1,'mission.created',$2) returning ${EC}`,[m.id,{goal:i.goal,taskCount:tasks.length}])).rows,"Initial event insert returned no row");
   return{mission:mapM(m),tasks,events:[mapE(e)],approvals:[]};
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
 async createApproval(i:{missionId:string;taskId:string;userId:string;requestedPayloadHash:string;expiresAt?:string}):Promise<ApprovalRecord>{
  if(!/^[a-f0-9]{64}$/.test(i.requestedPayloadHash))throw new TypeError("requestedPayloadHash must be a lowercase SHA-256 digest");
  return this.db.transaction(async tx=>{
   const r=one((await tx.query<A>(`insert into nexus.approvals (mission_id,task_id,user_id,requested_payload_hash,expires_at) select $1,$2,$3,$4,$5 where exists(select 1 from nexus.tasks t join nexus.missions m on m.id=t.mission_id where t.id=$2 and t.mission_id=$1 and m.user_id=$3) returning ${AC}`,[i.missionId,i.taskId,i.userId,i.requestedPayloadHash,i.expiresAt??null])).rows,"Approval rejected: task, mission, and owner must match");
   await tx.query(`insert into nexus.mission_events (mission_id,task_id,event_type,payload) values ($1,$2,'approval.requested',$3)`,[i.missionId,i.taskId,{approvalId:r.id,requestedPayloadHash:i.requestedPayloadHash,expiresAt:i.expiresAt??null}]);
   return mapA(r);
  });
 }
 async decideApproval(i:{approvalId:string;userId:string;decision:"approved"|"rejected";reason?:string;expectedStatus:"pending"}):Promise<ApprovalRecord>{
  return this.db.transaction(async tx=>{
   const r=one((await tx.query<A>(`update nexus.approvals set status=$3,decision_reason=$4,approved_by=$2,decided_at=now() where id=$1 and user_id=$2 and status=$5 and (expires_at is null or expires_at>now()) returning ${AC}`,[i.approvalId,i.userId,i.decision,i.reason??null,i.expectedStatus])).rows,"Approval decision conflict: not pending, expired, or not owned");
   await tx.query(`insert into nexus.mission_events (mission_id,task_id,event_type,payload) values ($1,$2,$3,$4)`,[r.mission_id,r.task_id,`approval.${i.decision}`,{approvalId:r.id,reason:i.reason??null}]);
   return mapA(r);
  });
 }
}
