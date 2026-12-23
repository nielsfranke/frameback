import type { Queue } from 'bullmq'

export const NOTIFICATION_SCHEDULER_ID = 'notification-processor'

/**
 * Schedule the notification check to run every minute.
 *
 * BullMQ 6 removed repeatable jobs in favour of job schedulers. Entries written
 * by BullMQ 5 stay in Redis under a hashed key, so every scheduler on this queue
 * other than ours is removed. Safe to run on each worker start.
 */
export async function scheduleNotificationChecks(
  queue: Pick<Queue, 'upsertJobScheduler' | 'getJobSchedulers' | 'removeJobScheduler'>
): Promise<void> {
  await queue.upsertJobScheduler(
    NOTIFICATION_SCHEDULER_ID,
    { pattern: '* * * * *' },
    {
      name: 'process-notifications',
      data: {},
      opts: {
        removeOnComplete: { count: 5 },
        removeOnFail: { count: 10 },
      },
    }
  )

  for (const scheduler of await queue.getJobSchedulers()) {
    if (scheduler.key !== NOTIFICATION_SCHEDULER_ID) {
      await queue.removeJobScheduler(scheduler.key)
    }
  }
}
