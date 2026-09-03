import app from '../hono/hono';
import accountService from '../service/account-service';
import result from '../model/result';
import userContext from '../security/user-context';
import accountProvisioningService from '../service/account-provisioning-service';

function disableCredentialCaching(c) {
	c.header('Cache-Control', 'no-store, private');
	c.header('Pragma', 'no-cache');
	c.header('Referrer-Policy', 'no-referrer');
}

app.get('/account/list', async (c) => {
	const list = await accountService.list(c, c.req.query(), userContext.getUserId(c));
	return c.json(result.ok(list));
});

app.delete('/account/delete', async (c) => {
	const lifecycle = await accountService.delete(c, c.req.query(), userContext.getUserId(c));
	return c.json(result.ok(lifecycle), 202);
});

app.post('/account/add', async (c) => {
	const account = await accountService.add(c, await c.req.json(), userContext.getUserId(c));
	return c.json(result.ok(account), 202);
});

app.get('/account/:id/mail-access', async (c) => {
	disableCredentialCaching(c);
	const access = await accountProvisioningService.getMailAccess(c, {
		accountId: c.req.param('id'),
		userId: userContext.getUserId(c),
	});
	return c.json(result.ok(access));
});

app.post('/account/:id/rotate-mail-password', async (c) => {
	disableCredentialCaching(c);
	const access = await accountProvisioningService.rotateMailPassword(c, {
		accountId: c.req.param('id'),
		userId: userContext.getUserId(c),
	});
	return c.json(result.ok(access));
});

app.put('/account/setName', async (c) => {
	await accountService.setName(c, await c.req.json(), userContext.getUserId(c));
	return c.json(result.ok());
});

app.put('/account/setForward', async (c) => {
	await accountService.setForward(c, await c.req.json(), userContext.getUserId(c));
	return c.json(result.ok());
});

app.put('/account/setAllReceive', async (c) => {
	await accountService.setAllReceive(c, await c.req.json(), userContext.getUserId(c));
	return c.json(result.ok());
});

app.put('/account/setAsTop', async (c) => {
	await accountService.setAsTop(c, await c.req.json(), userContext.getUserId(c));
	return c.json(result.ok());
});
