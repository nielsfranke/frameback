-- Additive migration:
-- 1. Shift legacy 0-based VideoGroup.sortOrder values to 1-based per project so
--    the first uploaded video no longer sorts last when read paths treat 0 as unpositioned.
-- 2. Add missing query indexes for due dates, video status, comments, review decisions,
--    and incomplete upload cleanup.

UPDATE "VideoGroup"
SET "sortOrder" = "sortOrder" + 1
WHERE "projectId" IN (
  SELECT DISTINCT "projectId" FROM "VideoGroup" WHERE "sortOrder" = 0
);

CREATE INDEX IF NOT EXISTS "Project_status_dueDate_idx" ON "Project"("status", "dueDate");
CREATE INDEX IF NOT EXISTS "Video_status_idx" ON "Video"("status");
CREATE INDEX IF NOT EXISTS "Video_status_createdAt_idx" ON "Video"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "Video_projectId_createdAt_idx" ON "Video"("projectId", "createdAt");
CREATE INDEX IF NOT EXISTS "ReviewDecision_videoId_createdAt_idx" ON "ReviewDecision"("videoId", "createdAt");
CREATE INDEX IF NOT EXISTS "VideoAsset_uploadCompletedAt_createdAt_idx" ON "VideoAsset"("uploadCompletedAt", "createdAt");
CREATE INDEX IF NOT EXISTS "ProjectUpload_uploadCompletedAt_createdAt_idx" ON "ProjectUpload"("uploadCompletedAt", "createdAt");
CREATE INDEX IF NOT EXISTS "Photo_uploadCompletedAt_createdAt_idx" ON "Photo"("uploadCompletedAt", "createdAt");
CREATE INDEX IF NOT EXISTS "Comment_projectId_createdAt_idx" ON "Comment"("projectId", "createdAt");
