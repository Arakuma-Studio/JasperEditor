/** The items of `source`, asked for `count` ahead of the one in use. */
export async function* ahead<T>(source: AsyncGenerator<T>, count: number): AsyncGenerator<T> {
	const asked: Promise<IteratorResult<T>>[] = [];
	try {
		for (;;) {
			while (asked.length <= count) {
				const item = source.next();
				// it is reported when its turn comes
				item.catch(() => undefined);
				asked.push(item);
			}
			const item = await asked.shift()!;
			if (item.done) return;
			yield item.value;
		}
	} finally {
		await source.return(undefined);
	}
}
