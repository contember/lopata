import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { handlers } from '../src/api/handlers/scheduled'
import { createScheduledController, cronMatchesDate, parseCron } from '../src/bindings/scheduled'

describe('parseCron', () => {
	test('parses every-minute cron', () => {
		const cron = parseCron('* * * * *')
		// Should match any date
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 5, 15, 12, 30)))).toBe(true)
	})

	test('parses specific values', () => {
		const cron = parseCron('5 14 1 6 3')
		// June 1 2025 is a Sunday (day 1), not Tuesday (day 3)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 5, 1, 14, 5)))).toBe(false)
		// June 3 2025 is a Tuesday
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 5, 3, 14, 5)))).toBe(false) // day is 3, not 1
	})

	test('parses ranges', () => {
		const cron = parseCron('1-5 * * * *')
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 1)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 3)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 5)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 6)))).toBe(false)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 0)))).toBe(false)
	})

	test('parses comma-separated values', () => {
		const cron = parseCron('0,15,30,45 * * * *')
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 15)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 30)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 45)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 10)))).toBe(false)
	})

	test('parses step values with wildcard', () => {
		const cron = parseCron('*/15 * * * *')
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 15)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 30)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 45)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 7)))).toBe(false)
	})

	test('parses step values with range', () => {
		const cron = parseCron('1-10/3 * * * *')
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 1)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 4)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 7)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 10)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 2)))).toBe(false)
	})

	test('parses step values from a start to the end of the field', () => {
		const cron = parseCron('5/20 * * * *')
		const minutes = Array.from({ length: 60 }, (_, minute) => minute)
		expect(minutes.filter(minute => cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, minute))))).toEqual([5, 25, 45])
		expect(() => parseCron('5/0 * * * *')).toThrow('Invalid step "5/0"')
	})

	test('throws on invalid expression (wrong number of fields)', () => {
		expect(() => parseCron('* * *')).toThrow('Invalid cron expression')
	})

	test('preserves original expression', () => {
		const cron = parseCron('*/5 * * * *')
		expect(cron.expression).toBe('*/5 * * * *')
	})

	test('@daily expands to 0 0 * * *', () => {
		const cron = parseCron('@daily')
		expect(cron.expression).toBe('@daily')
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 12, 0)))).toBe(false)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 5, 15, 0, 0)))).toBe(true)
	})

	test('@midnight is same as @daily', () => {
		const cron = parseCron('@midnight')
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 1, 0)))).toBe(false)
	})

	test('@hourly expands to 0 * * * *', () => {
		const cron = parseCron('@hourly')
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 5, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 5, 1)))).toBe(false)
	})

	test('@weekly runs on Sunday midnight', () => {
		const cron = parseCron('@weekly')
		// 2025-01-05 is a Sunday
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 5, 0, 0)))).toBe(true)
		// 2025-01-06 is a Monday
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 6, 0, 0)))).toBe(false)
	})

	test('@monthly expands to 0 0 1 * *', () => {
		const cron = parseCron('@monthly')
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 2, 1, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 2, 2, 0, 0)))).toBe(false)
	})

	test('@yearly expands to 0 0 1 1 *', () => {
		const cron = parseCron('@yearly')
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 1, 1, 0, 0)))).toBe(false)
	})

	test('@annually is same as @yearly', () => {
		const a = parseCron('@annually')
		const y = parseCron('@yearly')
		const d1 = new Date(Date.UTC(2025, 0, 1, 0, 0))
		const d2 = new Date(Date.UTC(2025, 5, 15, 12, 30))
		expect(cronMatchesDate(a, d1)).toBe(cronMatchesDate(y, d1))
		expect(cronMatchesDate(a, d2)).toBe(cronMatchesDate(y, d2))
	})

	test('parses day-of-week names', () => {
		const cron = parseCron('0 0 * * MON')
		// 2025-01-06 is a Monday
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 6, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 7, 0, 0)))).toBe(false)
	})

	test('parses day-of-week name range', () => {
		const cron = parseCron('0 0 * * MON-FRI')
		// 2025-01-06 Mon, 07 Tue, 08 Wed, 09 Thu, 10 Fri, 11 Sat, 12 Sun
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 6, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 10, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 11, 0, 0)))).toBe(false)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 12, 0, 0)))).toBe(false)
	})

	test('parses month names', () => {
		const cron = parseCron('0 0 1 JAN *')
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 1, 1, 0, 0)))).toBe(false)
	})

	test('parses month name range', () => {
		const cron = parseCron('0 0 1 MAR-JUN *')
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 2, 1, 0, 0)))).toBe(true) // Mar
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 5, 1, 0, 0)))).toBe(true) // Jun
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 1, 1, 0, 0)))).toBe(false) // Feb
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 6, 1, 0, 0)))).toBe(false) // Jul
	})

	test('parses comma-separated day names', () => {
		const cron = parseCron('0 0 * * MON,WED,FRI')
		// 2025-01-06 Mon, 07 Tue, 08 Wed, 09 Thu, 10 Fri
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 6, 0, 0)))).toBe(true) // Mon
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 8, 0, 0)))).toBe(true) // Wed
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 10, 0, 0)))).toBe(true) // Fri
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 7, 0, 0)))).toBe(false) // Tue
	})

	test('day/month names are case-insensitive', () => {
		const cron = parseCron('0 0 * jan sun')
		// 2025-01-05 is a Sunday in January
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 5, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 6, 0, 0)))).toBe(false)
	})

	test('special strings are case-insensitive', () => {
		const cron = parseCron('@DAILY')
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 12, 0)))).toBe(false)
	})
})

describe('cronMatchesDate', () => {
	test('every-minute matches any date', () => {
		const cron = parseCron('* * * * *')
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 5, 15, 12, 30)))).toBe(true)
	})

	test('specific minute matches only that minute', () => {
		const cron = parseCron('30 * * * *')
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 30)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 0)))).toBe(false)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 12, 30)))).toBe(true)
	})

	test('specific hour matches only that hour', () => {
		const cron = parseCron('0 14 * * *')
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 14, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 15, 0)))).toBe(false)
	})

	test('specific day of month', () => {
		const cron = parseCron('0 0 15 * *')
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 15, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 14, 0, 0)))).toBe(false)
	})

	test('specific month', () => {
		const cron = parseCron('0 0 1 6 *')
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 5, 1, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 0)))).toBe(false)
	})

	test('specific day of week', () => {
		const cron = parseCron('0 0 * * 2')
		// 2025-01-06 is a Monday (day 2)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 6, 0, 0)))).toBe(true)
		// 2025-01-07 is a Tuesday (day 3)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 7, 0, 0)))).toBe(false)
	})

	test('every 5 minutes', () => {
		const cron = parseCron('*/5 * * * *')
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 5)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 3)))).toBe(false)
	})

	test('midnight daily', () => {
		const cron = parseCron('0 0 * * *')
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 1, 0)))).toBe(false)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 1)))).toBe(false)
	})

	test('day name MON matches Monday', () => {
		const cron = parseCron('0 0 * * MON')
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 6, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 7, 0, 0)))).toBe(false)
	})

	test('month name JUN matches June', () => {
		const cron = parseCron('0 0 1 JUN *')
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 5, 1, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 0)))).toBe(false)
	})

	test('@daily matches midnight', () => {
		const cron = parseCron('@daily')
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 1, 12, 0)))).toBe(false)
	})
})

describe('Extended cron syntax: L, W, #', () => {
	test('L in day-of-month — last day of month', () => {
		const cron = parseCron('0 0 L * *')
		// January 31
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 31, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 30, 0, 0)))).toBe(false)
		// February 28 (non-leap year 2025)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 1, 28, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 1, 27, 0, 0)))).toBe(false)
		// February 29 (leap year 2024)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2024, 1, 29, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2024, 1, 28, 0, 0)))).toBe(false)
	})

	test('W in day-of-month — nearest weekday', () => {
		const cron = parseCron('0 0 15W * *')
		// 2025-01-15 is a Wednesday — exact match
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 15, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 14, 0, 0)))).toBe(false)

		// 2025-02-15 is Saturday → nearest weekday is Friday Feb 14
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 1, 14, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 1, 15, 0, 0)))).toBe(false)

		// 2025-06-15 is Sunday → nearest weekday is Monday Jun 16
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 5, 16, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 5, 15, 0, 0)))).toBe(false)
	})

	test('LW in day-of-month — last weekday of month', () => {
		const cron = parseCron('0 0 LW * *')
		// January 2025: 31st is a Friday → last weekday is 31
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 31, 0, 0)))).toBe(true)
		// February 2025: 28th is a Friday → last weekday is 28
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 1, 28, 0, 0)))).toBe(true)
		// March 2025: 31st is a Monday → last weekday is 31
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 2, 31, 0, 0)))).toBe(true)
	})

	test('# in day-of-week — Nth occurrence', () => {
		// 3#3 = 3rd Tuesday of the month
		const cron = parseCron('0 0 * * 3#3')
		// January 2025: Tuesdays are 7, 14, 21, 28 → 3rd Tuesday is 21st
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 21, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 14, 0, 0)))).toBe(false)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 28, 0, 0)))).toBe(false)
	})

	test('L in day-of-week — last occurrence of weekday', () => {
		// 6L = last Friday of the month
		const cron = parseCron('0 0 * * 6L')
		// January 2025: Fridays are 3, 10, 17, 24, 31 → last Friday is 31st
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 31, 0, 0)))).toBe(true)
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 24, 0, 0)))).toBe(false)
		// February 2025: Fridays are 7, 14, 21, 28 → last Friday is 28th
		expect(cronMatchesDate(cron, new Date(Date.UTC(2025, 1, 28, 0, 0)))).toBe(true)
	})
})

describe('Cloudflare weekdays and time zone', () => {
	/** The weekdays (UTC, 0 = Sunday) of the week from Sunday 2025-01-05 on which `cron` runs at noon. */
	const daysOf = (dayOfWeek: string) => {
		const cron = parseCron(`0 12 * * ${dayOfWeek}`)
		return [0, 1, 2, 3, 4, 5, 6].filter(day => cronMatchesDate(cron, new Date(Date.UTC(2025, 0, 5 + day, 12))))
	}

	test('numbers count from 1 = Sunday to 7 = Saturday', () => {
		expect(daysOf('1')).toEqual([0])
		expect(daysOf('7')).toEqual([6])
		expect(daysOf('2-6')).toEqual([1, 2, 3, 4, 5])
		expect(daysOf('1,7')).toEqual([0, 6])
		expect(daysOf('*/2')).toEqual([0, 2, 4, 6])
		expect(daysOf('3/2')).toEqual([2, 4, 6])
		expect(daysOf('MON/2')).toEqual([1, 3, 5])
		expect(daysOf('L')).toEqual([6])
		expect(daysOf('SUN')).toEqual([0])
		expect(daysOf('MON-FRI')).toEqual([1, 2, 3, 4, 5])
	})

	test.each(['0', '0-4', '1,0', '0-6/2', '0L', '0#1', '8'])('day of week %s is refused with an explanation', (dayOfWeek) => {
		expect(() => parseCron(`0 12 * * ${dayOfWeek}`)).toThrow(/Cloudflare counts weekdays from 1 = Sunday to 7 = Saturday.*SUN/)
	})

	test('the dashboard describes the same days', () => {
		const crons = ['0 2 * * 1', '0 2 * * 2-6', '0 2 * * 1,7']
		const config = { name: 'app', main: 'index.ts', triggers: { crons } }
		const ctx = { config, manager: null, registry: null, lopataConfig: null, routeDispatcher: null, hostRoutes: [] }
		expect(handlers['scheduled.listTriggers']({}, ctx).map(t => t.description)).toEqual([
			'At 02:00 on Sunday',
			'At 02:00 on weekdays',
			'At 02:00 on weekends',
		])
	})

	test('a schedule runs in UTC whatever the time zone of the machine', () => {
		const run = Bun.spawnSync([
			process.execPath,
			'-e',
			`import { cronMatchesDate, parseCron } from ${JSON.stringify(join(import.meta.dir, '../src/bindings/scheduled'))}
			const at = (cron, time) => cronMatchesDate(parseCron(cron), new Date(time))
			console.log(JSON.stringify([
				at('30 22 * * SUN', '2025-01-05T22:30:00Z'),
				at('30 22 31 DEC *', '2025-12-31T22:30:00Z'),
				at('30 22 L * *', '2025-01-31T22:30:00Z'),
				at('30 22 31W * *', '2025-01-31T22:30:00Z'),
				at('30 22 LW * *', '2025-01-31T22:30:00Z'),
				at('30 22 * * FRIL', '2025-01-31T22:30:00Z'),
				at('30 22 * * FRI#5', '2025-01-31T22:30:00Z'),
				at('30 7 * * MON', '2025-01-05T22:30:00Z'),
			]))`,
		], { env: { ...process.env, TZ: 'Asia/Tokyo' } })
		expect(JSON.parse(run.stdout.toString())).toEqual([true, true, true, true, true, true, true, false])
	})
})

describe('ScheduledController', () => {
	test('has scheduledTime and cron properties', () => {
		const now = Date.now()
		const controller = createScheduledController('*/5 * * * *', now)
		expect(controller.scheduledTime).toBe(now)
		expect(controller.cron).toBe('*/5 * * * *')
	})

	test('noRetry is callable (no-op in dev)', () => {
		const controller = createScheduledController('* * * * *', Date.now())
		expect(() => controller.noRetry()).not.toThrow()
	})

	test("type property returns 'scheduled'", () => {
		const controller = createScheduledController('* * * * *', Date.now())
		expect(controller.type).toBe('scheduled')
	})
})
