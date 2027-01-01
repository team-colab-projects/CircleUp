import { Controller, Inject } from '@nestjs/common';
import { GrpcMethod, Payload } from '@nestjs/microservices';
import type { ActorContext } from '@circleup/common';
import { CurrentActor, PublicRpc } from '../auth/grpc-auth.guard';
import { UsersService } from './users.service';

@Controller()
export class UsersController {
  constructor(@Inject(UsersService) private readonly users: UsersService) {}

  @GrpcMethod('IdentityService', 'GetUser')
  getUser(@Payload() input: { userId?: unknown }, @CurrentActor() actor: ActorContext) {
    return this.users.getUser(input, actor);
  }

  @GrpcMethod('IdentityService', 'GetMe')
  getMe(@Payload() _input: Record<string, never>, @CurrentActor() actor: ActorContext) {
    return this.users.getMe(actor);
  }

  @GrpcMethod('IdentityService', 'UpdateProfile')
  updateProfile(
    @Payload() input: { displayName?: unknown; avatarKey?: unknown; clearAvatar?: unknown; avatarColor?: unknown },
    @CurrentActor() actor: ActorContext,
  ) {
    return this.users.updateProfile(input, actor);
  }

  @GrpcMethod('IdentityService', 'UploadAvatar')
  uploadAvatar(
    @Payload() input: { groupId?: unknown; contentType?: unknown; data?: unknown },
    @CurrentActor() actor: ActorContext,
  ) {
    return this.users.uploadAvatar(input, actor);
  }

  @GrpcMethod('IdentityService', 'DeleteAvatar')
  deleteAvatar(
    @Payload() input: { groupId?: unknown },
    @CurrentActor() actor: ActorContext,
  ) {
    return this.users.deleteAvatar(input, actor);
  }

  @PublicRpc()
  @GrpcMethod('IdentityService', 'GetAvatar')
  getAvatar(@Payload() input: { avatarId?: unknown }) {
    return this.users.getAvatar(input);
  }
}
