const { ElMessage } = ElementPlus
const API_ENDPOINTS = {
    OPTION: '/option',
    FORWARD: '/forward'
};

const IMPORTABLE_KEYS = ['configValues', 'optionValues', 'title', 'desp'];

async function fetchData(endpoint, options = {}) {
    const response = await fetch(endpoint, options);
    if (!response.ok) {
        return Promise.reject(response);
    }
    return response.json();
}

function copyText(text) {
    navigator.clipboard.writeText(text).then(() => {
        ElMessage.success('复制成功');
    }).catch(() => {
        ElMessage.error('复制失败');
    });
}

const { createApp } = Vue;

const app = createApp({
    data() {
        return {
            activeName: 'AUTH_FORWARD_KEY',
            type: '',
            configValues: this.getLocalStorage('configValues') || {},
            optionValues: this.getLocalStorage('optionValues') || {},
            options: {},
            response: {},
            // 仅保存在当前页面内存中，不再写入 localStorage
            AUTH_FORWARD_KEY: '',
            title: this.getLocalStorage('title') || 'PushAllInOne 测试推送标题',
            desp: this.getLocalStorage('desp') || 'PushAllInOne 测试推送正文'
        };
    },
    computed: {
        currentNamespace() {
            return this.options[this.type]?.namespace || '';
        }
    },
    watch: {
        configValues: {
            handler(newVal) {
                this.setLocalStorage('configValues', newVal);
            },
            deep: true
        },
        optionValues: {
            handler(newVal) {
                this.setLocalStorage('optionValues', newVal);
            },
            deep: true
        },
        title(newVal) {
            this.setLocalStorage('title', newVal);
        },
        desp(newVal) {
            this.setLocalStorage('desp', newVal);
        }
    },
    methods: {
        exportConfig() {
            try {
                const exportData = {
                    configValues: this.configValues,
                    optionValues: this.optionValues,
                    title: this.title,
                    desp: this.desp
                };
                const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const link = document.createElement('a');
                link.href = url;
                link.download = 'push-all-in-cloud-config.json';
                document.body.appendChild(link);
                link.click();
                document.body.removeChild(link);
                URL.revokeObjectURL(url);
                ElMessage.success('导出成功（不含 AUTH_FORWARD_KEY，但仍可能包含渠道密钥，请妥善保管）');
            } catch (error) {
                console.error('导出失败:', error);
                ElMessage.error('导出失败');
            }
        },
        async handleImportFile(file) {
            try {
                const content = await file.raw.text();
                const importData = JSON.parse(content);

                // 验证导入数据的结构
                const requiredKeys = ['configValues', 'optionValues'];
                const missingKeys = requiredKeys.filter(key => !(key in importData));

                if (missingKeys.length > 0) {
                    throw new Error(`导入的配置文件缺少必要字段: ${missingKeys.join(', ')}`);
                }

                // 只导入允许的字段，避免旧配置文件把 AUTH_FORWARD_KEY 写回 localStorage
                IMPORTABLE_KEYS.forEach((key) => {
                    if (key in importData) {
                        this.setLocalStorage(key, importData[key]);
                    }
                });

                ElMessage.success('导入成功，页面将在 2 秒后刷新');
                setTimeout(() => {
                    window.location.reload();
                }, 2000);
            } catch (error) {
                console.error('导入失败:', error);
                ElMessage.error(`导入失败: ${error.message}`);
            }
        },
        setLocalStorage(key, value) {
            try {
                localStorage.setItem(key, JSON.stringify(value));
            } catch (error) {
                console.error('Failed to save to localStorage:', error);
            }
        },
        getLocalStorage(key) {
            try {
                const value = localStorage.getItem(key);
                return value ? JSON.parse(value) : null;
            } catch (error) {
                console.error('Failed to get from localStorage:', error);
                return null;
            }
        },
        clearLocalStorage() {
            localStorage.clear();
            ElMessage.success('已清除所有本地缓存数据');
            setTimeout(() => {
                window.location.reload();
            }, 1500);
        },
        async getOption() {
            const { data: { option } } = await fetchData(API_ENDPOINTS.OPTION);
            this.options = option;
            this.type = Object.keys(option)?.[0];
        },
        goToForward() {
            window.open('/forward', '_blank', 'noopener,noreferrer');
        },
        copyText,
        async postForward(form, done) {
            try {
                const type = this.type;
                const title = this.title;
                const desp = this.desp;
                const config = JSON.parse(this.getConfigValue(type));
                const option = JSON.parse(this.getOptionValue(type));
                const res = await fetchData(API_ENDPOINTS.FORWARD, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': this.AUTH_FORWARD_KEY ? ('Bearer ' + this.AUTH_FORWARD_KEY) : '',
                    },
                    body: JSON.stringify({ title, desp, type, config, option }),
                });
                this.response = res.data;
                ElMessage.success('推送成功');
            } catch (error) {
                console.error(error);
                ElMessage.error('推送失败');
            } finally {
                done();
            }
        },
        getConfigValue(type) {
            return JSON.stringify(this.configValues[type] || {}, null, 4);
        },
        getOptionValue(type) {
            const option = { ...this.optionValues[type] } || {};
            const filteredOption = Object.keys(option).reduce((acc, key) => {
                if (!(option[key] === '' || option[key] === null || option[key] === undefined || key.startsWith('$'))) {
                    acc[key] = option[key];
                }
                return acc;
            }, {});
            return JSON.stringify(filteredOption, null, 4);
        },
        tabChange(name) {
            if (!this.desp.includes(this.currentNamespace)) {
                this.desp = 'PushAllInOne 测试推送 - ' + this.currentNamespace;
            }
        }
    },
    mounted() {
        // 清理旧版本可能写入 localStorage 的 AUTH_FORWARD_KEY
        try {
            localStorage.removeItem('AUTH_FORWARD_KEY');
        } catch (error) {
            console.error('Failed to remove legacy AUTH_FORWARD_KEY:', error);
        }
        this.getOption();
    },
});
app.use(ElementPlus);
app.use(AVUE);
app.use(hljsVuePlugin);
app.mount('#app');
