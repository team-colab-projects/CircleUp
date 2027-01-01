import { ChatService } from './chat.service';
import { SocialService } from './social.service';
import { Module } from '@nestjs/common';
import { PrismaClient } from '../../generated/prisma';
import { GroupsController } from './groups.controller';
import { GroupsService } from './groups.service';
import { ChatNotificationOutbox } from './chat-notification-outbox';

@Module({
  controllers: [GroupsController],
  providers: [PrismaClient, ChatService, SocialService, GroupsService, ChatNotificationOutbox],
  exports: [GroupsService, SocialService],
})
export class GroupsModule {}
