const forwardService = {
	async tryConsume(c, account) {
		if (!account?.forwardEnabled || !account.forwardEmail) {
			return false;
		}

		const result = await c.env.db.prepare(`
			UPDATE user
			SET forward_count = forward_count + 1
			WHERE user_id = ?
				AND EXISTS (
					SELECT 1
					FROM role
					JOIN role_perm ON role_perm.role_id = role.role_id
					JOIN perm ON perm.perm_id = role_perm.perm_id
					WHERE role.role_id = user.type
						AND role.forward_count > 0
						AND user.forward_count < role.forward_count
						AND perm.perm_key = 'email:forward'
				)
				AND EXISTS (
					SELECT 1
					FROM forward_destination
					WHERE email = ? AND enabled = 1
				)
		`).bind(account.userId, account.forwardEmail).run();

		return result.meta.changes === 1;
	},

	async forward(c, message, account) {
		if (!await this.tryConsume(c, account)) {
			return false;
		}

		try {
			await message.forward(account.forwardEmail);
			return true;
		} catch (error) {
			console.error(`转发邮箱 ${account.forwardEmail} 失败：`, error);
			return false;
		}
	}
};

export default forwardService;
