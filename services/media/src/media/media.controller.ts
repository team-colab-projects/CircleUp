import { Controller } from '@nestjs/common';
import { GrpcMethod, RpcException } from '@nestjs/microservices';
import { Metadata,status } from '@grpc/grpc-js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { actor,check,db,directConversation,member,mutate,uuid,Tx } from './support';
import { accepts, ALLOWED_MEDIA_TYPES, IMAGE_TYPES, manages } from './domain';

async function object<T>(op:string,key:string,args:object={}):Promise<T>{
  const worker = resolve(__dirname, '../../worker/storage.py');
  const windows = process.platform === 'win32';
  const local = resolve(__dirname, '../../.venv', windows ? 'Scripts/python.exe' : 'bin/python');
  const python = process.env.MEDIA_PYTHON || (existsSync(local) ? local : windows ? 'python' : 'python3');
  try {
    const {stdout}=await promisify(execFile)(python,[worker,JSON.stringify({op,key,...args})],{timeout:30000});
    return JSON.parse(stdout);
  } catch (error) {
    const {code,stderr='',killed} = error as {code?:string|number;stderr?:string;killed?:boolean};
    const message = code==='ENOENT' || /Python was not found/i.test(stderr) ? 'Media worker requires Python. Check MEDIA_PYTHON.'
      : /ModuleNotFoundError|ImportError/.test(stderr) ? 'Install the media worker dependencies from worker/requirements.txt.'
      : /NoSuchBucket|KeyError: .MEDIA_BUCKET/.test(stderr) ? 'Photo storage bucket is missing. Check MEDIA_BUCKET.'
      : /NoCredentialsError|AccessDenied|SignatureDoesNotMatch|InvalidAccessKeyId/.test(stderr) ? 'Photo storage authentication failed. Check the media service configuration.'
      : killed || /EndpointConnectionError|ConnectTimeoutError/.test(stderr) ? 'Photo storage is unavailable. Check the storage endpoint.'
      : /UnidentifiedImageError|Unexpected upload|Invalid photo|DecompressionBombError/.test(stderr) ? 'Choose a valid JPEG, PNG or WebP photo and try again.'
      : 'Photo storage could not finish this operation.';
    console.error('[media]',op,code,stderr.split('\n').filter(Boolean).pop()?.match(/^[a-zA-Z0-9_.]+/)?.[0]);
    throw new RpcException({code:status.FAILED_PRECONDITION,message});
  }
}
const quota=BigInt(process.env.GROUP_MEDIA_BYTES ?? '1073741824');
async function usage(tx:Tx,groupId:string){
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${groupId},1))::text`;
  const stored=await tx.mediaAsset.aggregate({where:{groupId},_sum:{sizeBytes:true}});
  const pending=await tx.storageQuotaReservation.aggregate({where:{groupId,status:'RESERVED',expiresAt:{gt:new Date()}},_sum:{sizeBytes:true}});
  return (stored._sum.sizeBytes??0n)+(pending._sum.sizeBytes??0n);
}
@Controller()
export class MediaController {
  @GrpcMethod('MediaService','CreateUpload')
  async create(r:{groupId:string;filename:string;sizeBytes:unknown;contentType:string;albumId?:string;peerId?:string},md:Metadata){
    const uploaderId=actor(md);
    const directPeerId = r.peerId == null ? undefined : uuid(r.peerId);
    check(!directPeerId || (!r.groupId && !r.albumId && IMAGE_TYPES.includes(r.contentType)), 'Direct messages only support photo attachments');
    const groupId = directPeerId ? await directConversation(md, directPeerId) : uuid(r.groupId);
    if (!directPeerId) await member(md,groupId);
    check(r.filename?.trim() && r.filename.length<=255 && /^\d{1,10}$/.test(String(r.sizeBytes)),'Invalid file');
    const sizeBytes=BigInt(String(r.sizeBytes));
    const row=await mutate(md,'upload',r,async tx=>{
      check(accepts(r.contentType,sizeBytes,await usage(tx,groupId),quota),'Invalid file or quota exceeded');
      if(r.albumId)check(await tx.album.findFirst({where:{id:uuid(r.albumId),groupId}}),'Invalid album');
      const expiresAt=new Date(Date.now()+600000);
      const session=await tx.uploadSession.create({data:{groupId,uploaderId,directPeerId,objectKey:'staging/'+randomUUID(),
        expectedBytes:sizeBytes,expiresAt,filename:r.filename,mime:r.contentType,albumId:r.albumId,
        reservation:{create:{groupId,sizeBytes,expiresAt}}}});
      return {uploadId:session.id,key:session.objectKey};
    });
    const session=await db.uploadSession.findUnique({where:{id:row.uploadId}});
    check(session?.status==='PENDING' && session.expiresAt>new Date(),'Upload expired or used');
    return {uploadId:row.uploadId,uploadUrl:await object<string>('put',row.key,{size:Number(sizeBytes),mime:r.contentType})};
  }

  @GrpcMethod('MediaService','CompleteUpload')
  async complete(r:{uploadId:string},md:Metadata){
    const id=uuid(r.uploadId),uploaderId=actor(md);
    const s=await db.uploadSession.findFirst({where:{id,uploaderId}});
    check(s,'Missing session',status.NOT_FOUND);
    if (s.directPeerId) {
      check(await directConversation(md, s.directPeerId) === s.groupId, 'Conversation access changed', status.PERMISSION_DENIED);
    } else await member(md,s.groupId);
    if(s.assetId)return {assetId:s.assetId};
    check(s.status==='PENDING'&&s.expiresAt>new Date(),'Expired');
    const objectKey='photos/'+randomUUID();
    const bytes=await object<number>('process',s.objectKey,{target:objectKey,size:Number(s.expectedBytes),mime:s.mime});
    try {
      const result=await mutate(md,'complete',r,async tx=>{
        const used=await usage(tx,s.groupId);
        check(used-s.expectedBytes+BigInt(bytes)<=quota,'Group quota exceeded');
        const lock=await tx.uploadSession.updateMany({where:{id,status:'PENDING',expiresAt:{gt:new Date()}},data:{status:'COMPLETED'}});
        check(lock.count===1,'Session already used');
        const isStatic = IMAGE_TYPES.includes(s.mime);
        const asset=await tx.mediaAsset.create({data:{groupId:s.groupId,uploaderId,directPeerId:s.directPeerId,objectKey,thumbnailKey:isStatic?objectKey+'.thumb':null,
          albumId:s.albumId,filename:s.filename,contentType:isStatic?'image/jpeg':s.mime,sizeBytes:BigInt(bytes)}});
        await tx.uploadSession.update({where:{id},data:{assetId:asset.id}});
        await tx.storageQuotaReservation.update({where:{uploadId:id},data:{status:'CONSUMED'}});
        return {assetId:asset.id,objectKey};
      });
      if(result.objectKey!==objectKey)await object('delete',objectKey).catch(()=>undefined);
      return {assetId:result.assetId};
    } catch(error) {
      await object('delete',objectKey).catch(()=>undefined);
      throw error;
    }
  }

  @GrpcMethod('MediaService','CreateAlbum')
  async album(r:{groupId:string;name:string},md:Metadata){
    const groupId=uuid(r.groupId);
    check(manages(await member(md,groupId)),'Group admin required',status.PERMISSION_DENIED);
    check(r.name?.trim() && r.name.length<=100,'Invalid name');
    return mutate(md,'album',r,async tx=>({albumId:(await tx.album.create({data:{groupId,name:r.name.trim(),creatorId:actor(md)}})).id}));
  }

  @GrpcMethod('MediaService','SetCover')
  async cover(r:{albumId:string;assetId:string},md:Metadata){
    const albumId=uuid(r.albumId),id=uuid(r.assetId);
    const asset=await db.mediaAsset.findFirst({where:{albumId,id}});
    check(asset,'Photo not in album');
    check(manages(await member(md,asset.groupId)),'Group admin required',status.PERMISSION_DENIED);
    return mutate(md,'cover',r,async tx=>{
      await tx.album.update({where:{id:albumId},data:{coverId:id}});
      return {albumId};
    });
  }

  @GrpcMethod('MediaService','ListPhotos')
  async list(r:{groupId:string;albumId?:string;cursor?:string},md:Metadata){
    const groupId=uuid(r.groupId);
    const role = await member(md,groupId);
    const userId = actor(md);
    const rows=await db.mediaAsset.findMany({where:{groupId,directPeerId:null,contentType:{in:ALLOWED_MEDIA_TYPES},albumId:r.albumId?uuid(r.albumId):undefined,
      id:r.cursor?{gt:uuid(r.cursor)}:undefined},orderBy:{id:'asc'},take:11,include:{album:true}});
    const page = rows.slice(0, 10);
    const keys = [...new Set(page.flatMap(row => [row.objectKey, row.thumbnailKey ?? row.objectKey]))];
    const signedUrls = keys.length ? await object<string[]>('get_many', '', { keys }) : [];
    const urlsByKey = new Map(keys.map((key, index) => [key, signedUrls[index]]));
    const photos = page.map(row => ({
      assetId: row.id,
      albumId: row.albumId ?? '',
      isCover: row.album?.coverId === row.id,
      contentType: row.contentType,
      canDelete: row.uploaderId === userId || manages(role),
      url: urlsByKey.get(row.objectKey),
      thumbnail: urlsByKey.get(row.thumbnailKey ?? row.objectKey),
    }));
    return { photos, cursor: rows.length > 10 ? page[9].id : '' };
  }

  @GrpcMethod('MediaService','ListAlbums')
  async listAlbums(r: { groupId: string; cursor?: string }, md: Metadata) {
    const groupId = uuid(r.groupId);
    await member(md, groupId);
    const rows = await db.album.findMany({
      where: { groupId, ...(r.cursor ? { id: { gt: uuid(r.cursor) } } : {}) },
      orderBy: { id: 'asc' },
      take: 51,
      select: { id: true, name: true, _count: { select: { assets: { where: { contentType: { in: ALLOWED_MEDIA_TYPES } } } } } },
    });
    const page = rows.slice(0, 50);
    return {
      albums: page.map(row => ({ albumId: row.id, name: row.name, photoCount: row._count.assets })),
      cursor: rows.length > 50 ? page[49].id : '',
    };
  }

  @GrpcMethod('MediaService','GetDirectPhoto')
  async getDirectPhoto(r: { peerId: string; assetId: string }, md: Metadata) {
    const me = actor(md);
    const peer = uuid(r.peerId);
    const conversation = await directConversation(md, peer);
    const photo = await db.mediaAsset.findFirst({
      where: { id: uuid(r.assetId), groupId: conversation, contentType: { in: IMAGE_TYPES }, OR: [
        { uploaderId: me, directPeerId: peer },
        { uploaderId: peer, directPeerId: me },
      ] },
    });
    check(photo, 'Photo unavailable in this conversation', status.NOT_FOUND);
    return { photo: {
      assetId: photo.id,
      contentType: photo.contentType,
      url: await object<string>('get', photo.objectKey),
      thumbnail: await object<string>('get', photo.thumbnailKey ?? photo.objectKey),
    } };
  }

  @GrpcMethod('MediaService','GetGroupPhoto')
  async getGroupPhoto(r: { groupId: string; assetId: string }, md: Metadata) {
    const groupId = uuid(r.groupId);
    const role = await member(md, groupId);
    const photo = await db.mediaAsset.findFirst({
      where: { id: uuid(r.assetId), groupId, directPeerId: null, contentType: { in: IMAGE_TYPES } },
      include: { album: true },
    });
    check(photo, 'Photo unavailable in this group', status.NOT_FOUND);
    return { photo: {
      assetId: photo.id,
      albumId: photo.albumId ?? '',
      isCover: photo.album?.coverId === photo.id,
      contentType: photo.contentType,
      canDelete: photo.uploaderId === actor(md) || manages(role),
      url: await object<string>('get', photo.objectKey),
      thumbnail: await object<string>('get', photo.thumbnailKey ?? photo.objectKey),
    } };
  }

  @GrpcMethod('MediaService','DeletePhoto')
  async remove(r:{assetId:string},md:Metadata){
    const id=uuid(r.assetId);
    const result=await mutate(md,'delete',r,async tx=>{
      const asset=await tx.mediaAsset.findFirst({where:{id,directPeerId:null}});
      check(asset,'Photo unavailable',status.NOT_FOUND);
      const role=await member(md,asset.groupId);
      check(asset.uploaderId===actor(md)||manages(role),'Permission denied',status.PERMISSION_DENIED);
      await tx.album.updateMany({where:{coverId:id},data:{coverId:null}});
      await tx.mediaAsset.delete({where:{id}});
      await tx.$executeRaw`INSERT INTO pending_photo_delete (object_key) VALUES (${asset.objectKey})`;
      return {assetId:id};
    });
    void this.drainDeletes().catch(()=>console.error('Photo cleanup deferred'));
    return result;
  }

  private cleanup?:NodeJS.Timeout;
  private busy=false;
  onModuleInit(){
    this.cleanup=setInterval(()=>void this.drainDeletes().catch(()=>console.error('Photo cleanup deferred')),30000);
  }
  onModuleDestroy(){clearInterval(this.cleanup);}
  private async drainDeletes(){
    if(this.busy)return;
    this.busy=true;
    try {
      const rows=await db.$queryRaw<{object_key:string}[]>`SELECT object_key FROM pending_photo_delete ORDER BY attempted_at LIMIT 10`;
      for(const {object_key:key} of rows){
        await db.$executeRaw`UPDATE pending_photo_delete SET attempted_at=now() WHERE object_key=${key}`;
        await object('delete',key);
        await db.$executeRaw`DELETE FROM pending_photo_delete WHERE object_key=${key}`;
      }
    } finally {this.busy=false;}
  }
}
