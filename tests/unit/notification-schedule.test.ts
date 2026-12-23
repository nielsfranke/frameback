import { describe, expect, it, vi } from 'vitest'
import { NOTIFICATION_SCHEDULER_ID, scheduleNotificationChecks } from '../../src/worker/notification-schedule'

describe('scheduleNotificationChecks', () => {
  it('schedules the check every minute and removes only leftover BullMQ 5 entries', async () => {
    const queue = {
      upsertJobScheduler: vi.fn().mockResolvedValue({}),
      getJobSchedulers: vi.fn().mockResolvedValue([
        { key: '91826685e20d9ffdef6a8609688f8798', name: 'process-notifications' },
        { key: NOTIFICATION_SCHEDULER_ID, name: 'process-notifications' },
      ]),
      removeJobScheduler: vi.fn().mockResolvedValue(true),
    }

    await scheduleNotificationChecks(queue as never)

    expect(queue.upsertJobScheduler).toHaveBeenCalledWith(
      NOTIFICATION_SCHEDULER_ID,
      { pattern: '* * * * *' },
      expect.objectContaining({ name: 'process-notifications' })
    )
    expect(queue.removeJobScheduler.mock.calls).toEqual([['91826685e20d9ffdef6a8609688f8798']])
  })
})
