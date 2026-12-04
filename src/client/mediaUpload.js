// ============================================
// CLIENTE DE UPLOAD E COMPRESSAO ESTILO GOTAFIEL
// ============================================
(function initYourLifeMediaUpload() {
    const MAX_TARGET_DIMENSIONS = {
        avatar: { maxW: 512, maxH: 512, quality: 0.85 },
        cover: { maxW: 1440, maxH: 640, quality: 0.84 },
        post: { maxW: 1440, maxH: 1440, quality: 0.84 },
        message: { maxW: 1280, maxH: 1280, quality: 0.82 },
        community: { maxW: 720, maxH: 720, quality: 0.84 },
        wallpaper: { maxW: 1600, maxH: 1200, quality: 0.82 }
    };

    function readFileAsImage(file) {
        return new Promise((resolve, reject) => {
            const url = URL.createObjectURL(file);
            const img = new Image();
            img.onload = () => {
                URL.revokeObjectURL(url);
                resolve(img);
            };
            img.onerror = () => {
                URL.revokeObjectURL(url);
                reject(new Error('Nao foi possivel decodificar a imagem selecionada'));
            };
            img.src = url;
        });
    }

    async function compressImageToDataUrl(file, purpose = 'post') {
        const allowed = ['image/jpeg', 'image/png', 'image/webp'];
        if (!file || !allowed.includes(file.type)) {
            throw new Error('Formato invalido. Utilize apenas JPEG, PNG ou WebP.');
        }

        const spec = MAX_TARGET_DIMENSIONS[purpose] || MAX_TARGET_DIMENSIONS.post;
        const img = await readFileAsImage(file);
        const ratio = Math.min(1, spec.maxW / img.width, spec.maxH / img.height);
        const targetW = Math.max(1, Math.round(img.width * ratio));
        const targetH = Math.max(1, Math.round(img.height * ratio));

        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Navegador sem suporte a processamento de imagem');
        ctx.drawImage(img, 0, 0, targetW, targetH);

        let dataUrl = canvas.toDataURL('image/webp', spec.quality);
        if (!dataUrl.startsWith('data:image/webp')) {
            dataUrl = canvas.toDataURL('image/jpeg', spec.quality);
        }
        return dataUrl;
    }

    async function uploadImage(file, purpose, contextId = null) {
        if (!file) return null;
        const dataUrl = await compressImageToDataUrl(file, purpose);
        const api = window.apiService;
        if (!api) throw new Error('Servico de API indisponivel');
        return api.uploadImageDataUrl({
            purpose,
            fileName: file.name,
            dataUrl,
            contextId
        });
    }

    window.YourLifeMediaUpload = {
        compressImageToDataUrl,
        uploadImage
    };
})();
