import type { EventList } from "./protocol.ts";

/** Keeps the newest events. */
export class EventBuffer<T> {
	#events: T[] = [];
	#discarded = 0;
	#capacity: number;

	constructor(capacity: number) {
		this.#capacity = capacity;
	}

	add(event: T) {
		this.#events.push(event);
		if (this.#events.length > this.#capacity) {
			this.#events.shift();
			this.#discarded += 1;
		}
	}

	find(matches: (event: T) => boolean) {
		return this.#events.find(matches);
	}

	list(matches: (event: T) => boolean, limit: number): EventList<T> {
		const found = this.#events.filter(matches);
		return {
			entries: found.slice(-limit),
			omitted: Math.max(0, found.length - limit),
			discarded: this.#discarded,
		};
	}

	clear(matches: (event: T) => boolean = () => true) {
		this.#events = this.#events.filter((event) => !matches(event));
		this.#discarded = 0;
	}
}
