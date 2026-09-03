import app from '../hono/hono';
import result from '../model/result';
import settingService from '../service/setting-service';
import forwardDestinationService from '../service/forward-destination-service';
import userContext from '../security/user-context';
import BizError from '../error/biz-error';

app.put('/setting/set', async (c) => {
	await settingService.set(c, await c.req.json());
	return c.json(result.ok());
});

app.get('/setting/query', async (c) => {
	const setting = await settingService.get(c);
	return c.json(result.ok(setting));
});

app.get('/setting/websiteConfig', async (c) => {
	const setting = await settingService.websiteConfig(c);
	return c.json(result.ok(setting));
})

function requireAdmin(c) {
	if (userContext.getUser(c).email !== c.env.admin) {
		throw new BizError('Unauthorized', 403);
	}
}

app.get('/setting/forwardDestination/list', async (c) => {
	requireAdmin(c);
	return c.json(result.ok(await forwardDestinationService.list(c)));
});

app.post('/setting/forwardDestination/add', async (c) => {
	requireAdmin(c);
	const { email } = await c.req.json();
	return c.json(result.ok(await forwardDestinationService.add(c, email)));
});

app.put('/setting/forwardDestination/setEnabled', async (c) => {
	requireAdmin(c);
	const { forwardDestinationId, enabled } = await c.req.json();
	await forwardDestinationService.setEnabled(c, forwardDestinationId, enabled);
	return c.json(result.ok());
});

app.delete('/setting/forwardDestination/delete', async (c) => {
	requireAdmin(c);
	await forwardDestinationService.delete(c, c.req.query('forwardDestinationId'));
	return c.json(result.ok());
});

app.put('/setting/setBackground', async (c) => {
	const key = await settingService.setBackground(c, await c.req.json());
	return c.json(result.ok(key));
});

app.delete('/setting/deleteBackground', async (c) => {
	await settingService.deleteBackground(c);
	return c.json(result.ok());
});

