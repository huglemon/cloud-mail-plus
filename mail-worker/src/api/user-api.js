import app from '../hono/hono';
import userService from '../service/user-service';
import result from '../model/result';
import userContext from '../security/user-context';
import accountService from '../service/account-service';

app.delete('/user/delete', async (c) => {
	const lifecycle = await userService.physicsDelete(c, c.req.query());
	return c.json(result.ok(lifecycle), 202);
});

app.put('/user/setPwd', async (c) => {
	await userService.setPwd(c, await c.req.json());
	return c.json(result.ok());
});

app.put('/user/setStatus', async (c) => {
	const lifecycle = await userService.setStatus(c, await c.req.json());
	return c.json(result.ok(lifecycle), 202);
});

app.put('/user/setType', async (c) => {
	await userService.setType(c, await c.req.json());
	return c.json(result.ok());
});

app.get('/user/list', async (c) => {
	const data = await userService.list(c, c.req.query(), userContext.getUserId(c));
	return c.json(result.ok(data));
});

app.post('/user/add', async (c) => {
	const lifecycle = await userService.add(c, await c.req.json());
	return c.json(result.ok(lifecycle), 202);
});

app.put('/user/resetSendCount', async (c) => {
	await userService.resetSendCount(c, await c.req.json());
	return c.json(result.ok());
});

app.put('/user/restore', async (c) => {
	const lifecycle = await userService.restore(c, await c.req.json());
	return c.json(result.ok(lifecycle), 202);
});

app.get('/user/allAccount', async (c) => {
	const data = await accountService.allAccount(c, c.req.query());
	return c.json(result.ok(data));
});

app.delete('/user/deleteAccount', async (c) => {
	const lifecycle = await accountService.physicsDelete(c, c.req.query(), userContext.getUserId(c));
	return c.json(result.ok(lifecycle), 202);
});
