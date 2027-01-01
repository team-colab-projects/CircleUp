CREATE INDEX "Album_groupId_id_idx" ON "Album"("groupId", "id");
CREATE INDEX "MediaAsset_groupId_directPeerId_createdAt_id_idx" ON "MediaAsset"("groupId", "directPeerId", "createdAt", "id");
CREATE INDEX "MediaAsset_groupId_albumId_directPeerId_createdAt_id_idx" ON "MediaAsset"("groupId", "albumId", "directPeerId", "createdAt", "id");
