// ============================================
// GERENCIAMENTO DE CONTA, SENHA E EXCLUSAO LGPD
// ============================================
(function initYourLifeAccountSettings() {
    function createFormModal({ title, titleClass, description, fields, submitLabel, submitClass, showCancel = true, onSubmit }) {
        const overlay = document.createElement('div');
        overlay.className = 'fixed inset-0 bg-black bg-opacity-60 flex items-center justify-center z-50 p-4';

        const box = document.createElement('div');
        box.className = 'bg-white dark:bg-gray-800 rounded-2xl p-6 max-w-md w-full shadow-2xl space-y-4';

        const heading = document.createElement('h3');
        heading.className = titleClass || 'text-xl font-bold text-gray-900 dark:text-white';
        heading.textContent = title;
        box.appendChild(heading);

        if (description) {
            const desc = document.createElement('p');
            desc.className = 'text-sm text-gray-600 dark:text-gray-300';
            desc.textContent = description;
            box.appendChild(desc);
        }

        const form = document.createElement('form');
        form.className = 'space-y-3';
        const inputs = {};
        for (const field of fields) {
            const input = document.createElement('input');
            input.type = field.type || 'text';
            input.required = field.required !== false;
            if (field.minLength) input.minLength = field.minLength;
            input.placeholder = field.placeholder || '';
            input.className = 'w-full px-3 py-2 border rounded-lg dark:bg-gray-700 dark:border-gray-600 dark:text-white';
            inputs[field.name] = input;
            form.appendChild(input);
        }

        const actions = document.createElement('div');
        actions.className = 'flex justify-end gap-2 pt-2';

        if (showCancel) {
            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.textContent = 'Cancelar';
            cancelBtn.className = 'px-4 py-2 border rounded-lg text-gray-700 dark:text-gray-200 dark:border-gray-600';
            cancelBtn.addEventListener('click', () => overlay.remove());
            actions.appendChild(cancelBtn);
        }

        const submitBtn = document.createElement('button');
        submitBtn.type = 'submit';
        submitBtn.textContent = submitLabel;
        submitBtn.className = submitClass || 'px-4 py-2 bg-blue-600 text-white rounded-lg font-semibold hover:bg-blue-700';
        actions.appendChild(submitBtn);

        form.appendChild(actions);
        box.appendChild(form);
        overlay.appendChild(box);
        overlay.addEventListener('click', (event) => {
            if (showCancel && event.target === overlay) overlay.remove();
        });
        document.body.appendChild(overlay);

        form.addEventListener('submit', async (event) => {
            event.preventDefault();
            submitBtn.disabled = true;
            try {
                await onSubmit(inputs, () => overlay.remove());
            } catch (error) {
                window.Toast?.error(error.message || 'Erro ao processar operacao');
                submitBtn.disabled = false;
            }
        });
    }

    function openDeleteAccountModal() {
        createFormModal({
            title: 'Excluir conta permanentemente',
            titleClass: 'text-xl font-bold text-red-600 dark:text-red-400',
            description: 'Esta acao apaga seus posts, comentarios, amigos, notificacoes, imagens e dados pessoais conforme a LGPD. Nao pode ser desfeita.',
            fields: [
                { name: 'password', type: 'password', placeholder: 'Sua senha atual' },
                { name: 'confirmationText', type: 'text', placeholder: 'Digite EXCLUIR para confirmar' }
            ],
            submitLabel: 'Excluir minha conta',
            submitClass: 'px-4 py-2 bg-red-600 text-white rounded-lg font-semibold hover:bg-red-700',
            onSubmit: async (inputs, close) => {
                await window.apiService.deleteAccount({
                    password: inputs.password.value,
                    confirmationText: inputs.confirmationText.value
                });
                close();
                window.Toast?.success('Sua conta foi excluida permanentemente.');
                window.apiService.removeToken();
                window.location.reload();
            }
        });
    }

    function openChangePasswordModal() {
        createFormModal({
            title: 'Alterar senha',
            fields: [
                { name: 'currentPassword', type: 'password', placeholder: 'Senha atual' },
                { name: 'newPassword', type: 'password', minLength: 6, placeholder: 'Nova senha (minimo 6 caracteres)' }
            ],
            submitLabel: 'Salvar senha',
            onSubmit: async (inputs, close) => {
                await window.apiService.changePassword({
                    currentPassword: inputs.currentPassword.value,
                    newPassword: inputs.newPassword.value
                });
                close();
                window.Toast?.success('Senha alterada com sucesso.');
            }
        });
    }

    function openForgotPasswordModal() {
        createFormModal({
            title: 'Recuperar acesso',
            description: 'Informe seu e-mail cadastrado. Se ele existir, enviaremos um link valido por 15 minutos.',
            fields: [{ name: 'email', type: 'email', placeholder: 'seu@email.com' }],
            submitLabel: 'Enviar link',
            onSubmit: async (inputs, close) => {
                const res = await window.apiService.forgotPassword(inputs.email.value.trim());
                close();
                window.Toast?.info(res.message || 'Solicitacao processada.');
            }
        });
    }

    function openResetTokenDialogIfPresent() {
        const params = new URLSearchParams(window.location.search);
        const token = params.get('resetToken');
        if (!token) return;
        createFormModal({
            title: 'Definir nova senha',
            fields: [{ name: 'newPassword', type: 'password', minLength: 6, placeholder: 'Nova senha (minimo 6 caracteres)' }],
            submitLabel: 'Atualizar senha',
            submitClass: 'w-full px-4 py-2 bg-blue-600 text-white rounded-lg font-semibold',
            showCancel: false,
            onSubmit: async (inputs, close) => {
                await window.apiService.resetPassword({ token, newPassword: inputs.newPassword.value });
                close();
                window.history.replaceState({}, document.title, window.location.pathname);
                window.Toast?.success('Senha redefinida. Faca login com a nova senha.');
            }
        });
    }

    async function requestHumanModerationReview(targetType = 'post', targetId = 'auto') {
        const reason = window.prompt('Descreva por que voce acredita que este bloqueio automatico foi um falso positivo (LGPD Art. 20):');
        if (!reason || reason.trim().length < 5) return;
        try {
            await window.apiService.submitModerationAppeal({ targetType, targetId, reason: reason.trim() });
            window.Toast?.success('Solicitacao de revisao humana enviada a moderacao.');
        } catch (error) {
            window.Toast?.error(error.message || 'Nao foi possivel enviar a revisao');
        }
    }

    window.YourLifeAccountSettings = {
        openDeleteAccountModal,
        openChangePasswordModal,
        openForgotPasswordModal,
        openResetTokenDialogIfPresent,
        requestHumanModerationReview
    };
})();
