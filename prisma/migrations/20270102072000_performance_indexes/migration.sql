-- Additive performance indexes for hot queries (calendar, video/asset cleanup, album pagination, comment cancellation)
CREATE INDEX IF NOT EXISTS "Project_dueDate_idx" ON "Project"("dueDate");
CREATE INDEX IF NOT EXISTS "Video_thumbnailPath_idx" ON "Video"("thumbnailPath");
CREATE INDEX IF NOT EXISTS "VideoAsset_storagePath_idx" ON "VideoAsset"("storagePath");
CREATE INDEX IF NOT EXISTS "Photo_albumId_createdAt_idx" ON "Photo"("albumId", "createdAt");
CREATE INDEX IF NOT EXISTS "NotificationQueue_data_commentId_idx" ON "NotificationQueue" ((data->>'commentId')) WHERE (data->>'commentId') IS NOT NULL;
