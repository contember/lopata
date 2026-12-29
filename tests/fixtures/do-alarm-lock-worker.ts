import { DurableObjectBase } from '../../src/bindings/durable-object'

export class AlarmLock extends DurableObjectBase {
	private readonly log: string[] = []

	events() {
		return this.log
	}

	async alarm({ retryCount }: { retryCount: number }) {
		this.log.push(`start ${retryCount}`)
		try {
			await this.ctx.storage.put('handled', true)
		} catch (e) {
			this.log.push(`locked ${retryCount}`)
			throw e
		}
		this.log.push(`done ${retryCount}`)
	}
}
