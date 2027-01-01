import { Controller } from '@nestjs/common';
import { GrpcMethod, RpcException } from '@nestjs/microservices';
import { Metadata, status } from '@grpc/grpc-js';
import { actor, check, db, member, mutate, uuid } from './support';
import { Allocation, minor, simplify, split } from './domain';

type Payment = { groupId:string; amount:{minorUnits:unknown;currency:string} };
type Expense = Payment & {payerId:string; description:string; splitType:number; shares:Allocation[]};
function money(r:Payment){
  uuid(r.groupId);
  check(/^[A-Z]{3}$/.test(r.amount?.currency ?? ''),'Currency required');
  try {
    const amountMinor=minor(r.amount.minorUnits);
    if(amountMinor>0n) return {amountMinor,currency:r.amount.currency};
  } catch {}
  throw new RpcException({code:status.INVALID_ARGUMENT,message:'Invalid amount'});
}
@Controller()
export class ExpensesController {
  @GrpcMethod('ExpensesService','CreateExpense')
  async createExpense(r:Expense, md:Metadata) {
    const createdById=actor(md);
    const {amountMinor,currency}=money(r);
    const payerId=uuid(r.payerId);
    check(r.description?.trim() && r.shares?.length && r.shares.length<=500,'Description and shares required');
    const splitType=([null,'EQUAL','EXACT','PERCENTAGE'] as const)[r.splitType];
    check(splitType,'Invalid split type');
    let shares: ReturnType<typeof split>;
    try {
      shares=split(amountMinor,r.splitType,r.shares.map(s=>({...s,userId:uuid(s.userId)})));
    } catch {
      throw new RpcException({code:status.INVALID_ARGUMENT,message:'Invalid allocations'});
    }
    await member(md,r.groupId);
    const participants=[...new Set([payerId,...shares.map(s=>s.userId)])];
    for(let i=0;i<participants.length;i+=20)
      await Promise.all(participants.slice(i,i+20).map(id=>member(md,r.groupId,id)));
    const data={groupId:r.groupId,createdById,payerId,description:r.description,amountMinor,currency,splitType};
    const snapshot=JSON.parse(JSON.stringify({...data,shares},(_,v)=>typeof v==='bigint'?String(v):v));
    return mutate(md,'create',snapshot,async(tx,idempotencyKey)=>{
      const expense=await tx.expense.create({data:{...data,idempotencyKey,shares:{create:shares},
        revisions:{create:{actorId:createdById,version:1,action:'CREATED',snapshot}}}});
      return {expenseId:expense.id};
    });
  }

  @GrpcMethod('ExpensesService','RecordSettlement')
  async recordSettlement(r:Payment & {recipientId:string},md:Metadata){
    const payerId=actor(md),recipientId=uuid(r.recipientId);
    const data={...money(r),payerId,recipientId,groupId:r.groupId};
    check(payerId!==recipientId,'Cannot pay yourself');
    await member(md,r.groupId);
    await member(md,r.groupId,recipientId);
    return mutate(md,'record',r,async(tx,idempotencyKey)=>{
      const row=await tx.expenseSettlement.create({data:{...data,idempotencyKey}});
      return {settlementId:row.id};
    });
  }

  @GrpcMethod('ExpensesService','ConfirmSettlement')
  async confirm(r:{settlementId:string},md:Metadata){
    const id=uuid(r.settlementId),recipientId=actor(md);
    const row=await db.expenseSettlement.findFirst({where:{id,recipientId}});
    check(row,'Settlement unavailable',status.NOT_FOUND);
    await member(md,row.groupId);
    return mutate(md,'confirm',r,async tx=>{
      await tx.expenseSettlement.updateMany({where:{id,recipientId,confirmedAt:null},data:{confirmedAt:new Date()}});
      return {settlementId:id};
    });
  }

  @GrpcMethod('ExpensesService','GetBalances')
  async balances(request:{groupId:string;currency:string;beforeExpenseId?:string},md:Metadata){
    const where={groupId:request.groupId,currency:request.currency};
    const viewer=actor(md);
    check(/^[A-Z]{3}$/.test(where.currency ?? ''),'Currency required');
    await member(md,where.groupId);
    const active = {...where,deletedAt:null};
    const [payers,shares,settlements,pending,expenses] = await db.$transaction(async tx => {
      const cursor = request.beforeExpenseId ? await tx.expense.findFirst({ where: {...active, id:request.beforeExpenseId}, select:{ id:true,createdAt:true } }) : null;
      check(!request.beforeExpenseId || cursor, 'History changed. Refresh expenses.');
      return Promise.all([
        tx.expense.groupBy({ by:['payerId'], where:active, _sum:{amountMinor:true} }),
        tx.expenseShare.groupBy({ by:['userId'], where:{expense:active}, _sum:{amountMinor:true} }),
        tx.expenseSettlement.groupBy({ by:['payerId','recipientId'], where:{...where,confirmedAt:{not:null}}, _sum:{amountMinor:true} }),
        tx.expenseSettlement.findMany({where:{...where,confirmedAt:null,OR:[{recipientId:viewer},{payerId:viewer}]},orderBy:{createdAt:'desc'}}),
        tx.expense.findMany({ where:{...active,...(cursor ? {OR:[{createdAt:{lt:cursor.createdAt}},{createdAt:cursor.createdAt,id:{lt:cursor.id}}]} : {})}, orderBy:[{createdAt:'desc'},{id:'desc'}],take:26,select:{id:true,description:true,payerId:true,amountMinor:true,createdAt:true} }),
      ]);
    },{isolationLevel:'RepeatableRead',maxWait:10_000,timeout:15_000});
    const net=new Map<string,bigint>();
    const add=(id:string,n:bigint)=>net.set(id,(net.get(id)??0n)+n);
    for(const e of payers) add(e.payerId,e._sum.amountMinor??0n);
    for(const share of shares) add(share.userId,-(share._sum.amountMinor??0n));
    for(const settlement of settlements){const n=settlement._sum.amountMinor??0n;add(settlement.payerId,n);add(settlement.recipientId,-n);}
    const entries=expenses.slice(0,25).map(e=>({
      expenseId:e.id,description:e.description,payerId:e.payerId,
      amountMinor:String(e.amountMinor),createdAt:e.createdAt.toISOString()
    }));
    const pendingRepayments=pending.map(s=>({settlementId:s.id,payerId:s.payerId,
      recipientId:s.recipientId,amountMinor:String(s.amountMinor)}));
    return {entries,pendingRepayments,nextExpenseId:expenses.length>25 ? entries[24].expenseId : '',
      balances:[...net].map(([userId,n])=>({userId,amountMinor:String(n)})),debts:simplify(net)};
  }
}
