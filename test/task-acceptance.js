import http from 'node:http';
import zlib from 'node:zlib';
import chai from 'chai';

import fetch, {Request} from '../src/index.js';

const {expect} = chai;

const MANIFEST = JSON.stringify({
	version: '2026-12-10',
	images: Array.from({length: 500}, (_, index) => `https://oss.example.com/img/big-${index}.jpg`)
});
const MANIFEST_BUFFER = Buffer.from(MANIFEST);
const GZIPPED_MANIFEST = zlib.gzipSync(MANIFEST_BUFFER);

const GRAY_VALUES = ['gray-alpha', 'gray-beta', 'gray-gamma'];

describe('detail page pre-render manifest acceptance', () => {
	let originServer;
	let storageServer;
	let originBase;
	let storageBase;

	before(async () => {
		originServer = http.createServer((request, response) => {
			const url = new URL(request.url, 'http://origin.example');

			if (url.pathname === '/detail') {
				response.writeHead(302, {location: `${storageBase}/gw-auth`});
				response.end();
				return;
			}

			if (url.pathname === '/manifest-back') {
				if (request.headers.authorization !== 'Bearer detail-secret') {
					response.writeHead(401, {'content-type': 'application/json'});
					response.end(JSON.stringify({login: false}));
					return;
				}

				response.writeHead(200, {
					'content-type': 'application/json; charset=utf-8',
					'x-gray-bucket': GRAY_VALUES,
					'x-gray-bucket-owner': 'other-team-marker'
				});
				response.end(MANIFEST_BUFFER);
				return;
			}

			if (url.pathname === '/manifest-plain') {
				response.writeHead(200, {'content-type': 'application/json'});
				response.end(MANIFEST_BUFFER);
				return;
			}

			if (url.pathname.startsWith('/chain/')) {
				const step = Number(url.pathname.split('/')[2]);
				if (step < 4) {
					response.writeHead(302, {location: `/chain/${step + 1}`});
					response.end();
				} else {
					response.writeHead(200, {'content-type': 'text/plain'});
					response.end('chain-done');
				}

				return;
			}

			if (url.pathname === '/gz-final') {
				response.writeHead(200, {
					'content-type': 'application/json',
					'content-encoding': 'gzip'
				});
				response.end(GZIPPED_MANIFEST);
				return;
			}

			response.writeHead(404);
			response.end('not found');
		});

		storageServer = http.createServer((request, response) => {
			const url = new URL(request.url, 'http://storage.example');

			if (url.pathname === '/gw-auth') {
				response.writeHead(302, {location: '/obj-redirect'});
				response.end();
				return;
			}

			if (url.pathname === '/obj-redirect') {
				response.writeHead(302, {location: `${originBase}/manifest-back`});
				response.end();
				return;
			}

			if (url.pathname === '/gw-gz') {
				response.writeHead(302, {location: `${originBase}/gz-final`});
				response.end();
				return;
			}

			response.writeHead(404);
			response.end();
		});

		await new Promise(resolve => {
			originServer.listen(0, '127.0.0.1', resolve);
		});
		await new Promise(resolve => {
			storageServer.listen(0, '127.0.0.2', resolve);
		});
		originBase = `http://127.0.0.1:${originServer.address().port}`;
		storageBase = `http://127.0.0.2:${storageServer.address().port}`;
	});

	after(async () => {
		await new Promise(resolve => {
			originServer.close(resolve);
		});
		await new Promise(resolve => {
			storageServer.close(resolve);
		});
	});

	it('reads the same response twice with byte-identical sequential content', async () => {
		const response = await fetch(`${originBase}/manifest-plain`);
		const first = await response.text();
		const second = await response.text();
		expect(second).to.equal(first);
		expect(Buffer.from(second)).to.deep.equal(MANIFEST_BUFFER);
		expect(response.bodyUsed).to.equal(true);
	});

	it('reads the same response twice concurrently with byte-identical content', async () => {
		const response = await fetch(`${originBase}/manifest-plain`);
		const [first, second] = await Promise.all([response.text(), response.text()]);
		expect(second).to.equal(first);
		expect(first).to.equal(MANIFEST);
	});

	it('returns identical bytes across text() and arrayBuffer() replays', async () => {
		const response = await fetch(`${originBase}/manifest-plain`);
		const text = await response.text();
		const bytes = Buffer.from(await response.arrayBuffer());
		expect(bytes).to.deep.equal(Buffer.from(text));
	});

	it('gives every retry of a reused Request the full redirect budget', async () => {
		const request = new Request(`${originBase}/chain/0`, {follow: 4});

		const first = await fetch(request);
		expect(await first.text()).to.equal('chain-done');
		expect(first.url).to.equal(`${originBase}/chain/4`);

		const retry = await fetch(request);
		expect(await retry.text()).to.equal('chain-done');
		expect(retry.url).to.equal(`${originBase}/chain/4`);
	});

	it('does not pre-consume redirect count when retrying a counted Request', async () => {
		const carried = new Request(`${originBase}/chain/0`, {follow: 4, counter: 4});
		const response = await fetch(carried);
		expect(response.url).to.equal(`${originBase}/chain/4`);
		expect(await response.text()).to.equal('chain-done');
	});

	it('keeps duplicate same-name header values in order without cross-marking', async () => {
		const response = await fetch(`${originBase}/detail`, {
			headers: {authorization: 'Bearer detail-secret'}
		});
		expect(response.status).to.equal(200);

		expect(response.headers.getAll('x-gray-bucket')).to.deep.equal(GRAY_VALUES);
		expect(response.headers.raw()['x-gray-bucket']).to.deep.equal(GRAY_VALUES);

		const joined = response.headers.get('x-gray-bucket');
		expect(joined).to.equal(GRAY_VALUES.join(', '));
		const firstMarker = joined.split(',')[0].trim();
		expect(firstMarker).to.equal('gray-alpha');
		expect(firstMarker).to.not.equal('other-team-marker');
		expect(response.headers.get('x-gray-bucket-owner')).to.equal('other-team-marker');
	});

	it('keeps the authorization header when the chain loops back to the origin', async () => {
		const response = await fetch(`${originBase}/detail`, {
			headers: {authorization: 'Bearer detail-secret'}
		});
		expect(response.status).to.equal(200);
		const body = await response.text();
		expect(body).to.include('big-0.jpg');
		expect(response.url).to.equal(`${originBase}/manifest-back`);
		expect(response.redirected).to.equal(true);
	});

	it('decodes a gzip manifest reached after a redirect exactly once', async () => {
		const response = await fetch(`${storageBase}/gw-gz`);
		expect(response.status).to.equal(200);
		expect(response.headers.get('content-encoding')).to.equal('gzip');
		expect(await response.text()).to.equal(MANIFEST);
	});
});
