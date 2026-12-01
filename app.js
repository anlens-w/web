/* 学生信息管理系统 · 前端（Vue 3 全局构建，无打包）
 *
 * 约定：
 * - 所有写请求都带 X-CSRFToken（从 csrftoken cookie 读），配合后端 CSRF 校验。
 * - 接口统一返回 {ok:true,data:...} 或 {ok:false,error,fields}。
 * - 401 时自动回到登录页，不弹一堆红字。
 */
(function () {
  const { createApp } = Vue;

  function getCookie(name) {
    const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : '';
  }

  class ApiError extends Error {
    constructor(status, payload) {
      super((payload && payload.error) || '请求失败');
      this.status = status;
      this.payload = payload || {};
      this.fields = (payload && payload.fields) || {};
    }
  }

  // 手机端网络经常“请求发出去了但一直不回”，没有超时按钮就会永远停在“请稍候…”
  const TIMEOUT_MS = 20000;

  async function api(path, { method = 'GET', body = null, retry = true } = {}) {
    const headers = { Accept: 'application/json' };
    if (body !== null) headers['Content-Type'] = 'application/json';
    if (method !== 'GET') headers['X-CSRFToken'] = getCookie('csrftoken');

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);

    let resp;
    try {
      resp = await fetch(path, {
        method,
        headers,
        credentials: 'same-origin',   // 带上 session cookie
        body: body === null ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (e) {
      throw new ApiError(0, {
        error: e && e.name === 'AbortError'
          ? '请求超时了（' + (TIMEOUT_MS / 1000) + ' 秒没响应），检查一下手机和电脑是不是同一个 WiFi'
          : '连不上服务器，检查一下网络',
      });
    } finally {
      clearTimeout(timer);
    }
    

    let data = null;
    try { data = await resp.json(); } catch (e) { data = null; }

    // CSRF token 过期：拿一个新的再试一次（只重试一次，避免死循环）
    if (resp.status === 403 && data && data.code === 'csrf_failed' && retry) {
      await fetch('/api/auth/csrf', { credentials: 'same-origin' });
      return api(path, { method, body, retry: false });
    }
    if (!resp.ok || !data || data.ok === false) {
      throw new ApiError(resp.status, data);
    }
    return data.data;
  }

  createApp({
    data() {
      return {
        user: null,
        authMode: 'login',
        authForm: { username: '', password: '', password2: '', remember: false },
        authFields: {},
        authError: '',
        authBusy: false,
        composing: false,   // 手机输入法拼字中

        view: 'students',
        pageError: '',
        toast: { text: '', kind: '' },
        _toastTimer: null,

        stats: { students: 0, colleges: 0, majors: 0, classes: 0 },

        students: [],
        page: { count: 0, page: 1, pages: 1, size: 10 },
        filters: { keyword: '', college: '', major: '', class_id: '', status: '' },

        colleges: [],
        allMajors: [],
        allClasses: [],
        majors: [],
        classes: [],
        logs: [],
        entityCollegeFilter: '',
        entityMajorFilter: '',

        studentModal: {
          open: false, id: null, busy: false, errors: {},
          college: '', major: '',
          form: { sno: '', name: '', gender: 'M', status: 'active', class_id: '',
                  phone: '', email: '', remark: '' },
        },
        entityModal: { open: false, kind: 'college', id: null, busy: false, errors: {}, form: {} },
        confirmModal: { open: false, kind: '', item: null, busy: false, text: '' },
      };
    },

    computed: {
      filterMajors() {
        return this.filters.college
          ? this.allMajors.filter((m) => String(m.college_id) === String(this.filters.college))
          : this.allMajors;
      },
      filterClasses() {
        let list = this.allClasses;
        if (this.filters.major) list = list.filter((c) => String(c.major_id) === String(this.filters.major));
        else if (this.filters.college) {
          const ids = new Set(this.filterMajors.map((m) => m.id));
          list = list.filter((c) => ids.has(c.major_id));
        }
        return list;
      },
      studentModalMajors() {
        return this.studentModal.college
          ? this.allMajors.filter((m) => String(m.college_id) === String(this.studentModal.college))
          : [];
      },
      studentModalClasses() {
        return this.studentModal.major
          ? this.allClasses.filter((c) => String(c.major_id) === String(this.studentModal.major))
          : [];
      },
      // 权限：后端也会拦（403），这里只是别让人白点
      canWrite() {
        return !!(this.user && this.user.can_write);
      },
      canViewLogs() {
        return !!(this.user && this.user.can_view_logs);
      },
    },

    methods: {
      emptyStudentForm() {
        return { sno: '', name: '', gender: 'M', status: 'active', class_id: '',
                 phone: '', email: '', remark: '' };
      },

      notify(text, kind = 'ok') {
        this.toast = { text, kind };
        clearTimeout(this._toastTimer);
        this._toastTimer = setTimeout(() => { this.toast = { text: '', kind: '' }; }, 2600);
      },

      titleOf(view) {
        return { students: '学生管理', colleges: '学院管理', majors: '专业管理',
                 classes: '班级管理', logs: '操作日志' }[view] || '';
      },
      entityLabel(kind) {
        return { college: '学院', major: '专业', class: '班级' }[kind] || '';
      },

      async boot() {
        try {
          this.user = await api('/api/auth/me');
          await this.reloadAll();
        } catch (e) {
          this.user = null;   // 未登录：停在登录页
        }
      },

      async reloadAll() {
        await Promise.all([this.loadColleges(), this.loadAllMajors(), this.loadAllClasses(), this.loadStats()]);
        await this.loadStudents(1);
      },

      // ---------------- 认证 ----------------
      async submitAuth() {
        // 手机输入法还在拼字（中文候选没上屏）时按“前往”会先触发 submit，这里跳过，避免把半截字当用户名
        if (this.composing) return;
        this.authError = '';
        this.authFields = {};
        if (this.authBusy) return;   // 双击/连点只发一次
        this.authBusy = true;
        try {
          // 浏览器记住密码时是直接往输入框里填的，不触发 input 事件，v-model 拿不到值。
          // 所以 authForm 空的时候，再从输入框本身读一次（ref 拿 DOM）。
          const elU = this.$refs.u, elP = this.$refs.p, elP2 = this.$refs.p2;
          const rawU = this.authForm.username || (elU && elU.value) || '';
          const rawP = this.authForm.password || (elP && elP.value) || '';
          const rawP2 = this.authForm.password2 || (elP2 && elP2.value) || '';
          const username = String(rawU).trim();
          if (rawU !== this.authForm.username) this.authForm.username = username;
          if (rawP !== this.authForm.password) this.authForm.password = rawP;
          const path = this.authMode === 'login' ? '/api/auth/login' : '/api/auth/register';
          const payload = this.authMode === 'login'
            ? { username: username, password: rawP, remember: this.authForm.remember }
            : { username: username, password: rawP, password2: rawP2 };
          const data = await api(path, { method: 'POST', body: payload });
          this.user = data;
          this.authForm.password = '';
          this.authForm.password2 = '';
          await this.reloadAll();
          this.notify(this.authMode === 'login'
            ? '登录成功（' + (data.role_label || '') + '）'
            : '注册成功，已登录。新账号只能查看，要改数据得让老师在后台开权限');
        } catch (e) {
          this.authError = e.message;
          this.authFields = e.fields || {};
        } finally {
          this.authBusy = false;
        }
      },

      async logout() {
        try { await api('/api/auth/logout', { method: 'POST', body: {} }); } catch (e) { /* 忽略 */ }
        this.user = null;
        this.view = 'students';
        this.students = [];
      },

      // ---------------- 基础数据 ----------------
      async loadStats() {
        try { this.stats = await api('/api/stats'); } catch (e) { /* 忽略 */ }
      },
      async loadColleges() {
        const data = await api('/api/colleges');
        this.colleges = data.results;
        this.stats.colleges = this.colleges.length;
      },
      async loadAllMajors() {
        const data = await api('/api/majors');
        this.allMajors = data.results;
        this.stats.majors = this.allMajors.length;
      },
      async loadAllClasses() {
        const data = await api('/api/classes');
        this.allClasses = data.results;
        this.stats.classes = this.allClasses.length;
      },

      // ---------------- 学生列表 ----------------
      async loadStudents(pageNo) {
        this.pageError = '';
        const q = new URLSearchParams();
        q.set('page', pageNo || 1);
        q.set('size', this.page.size || 10);
        Object.entries(this.filters).forEach(([k, v]) => { if (v) q.set(k, v); });
        try {
          const data = await api('/api/students?' + q.toString());
          this.students = data.results;
          this.page = { count: data.count, page: data.page, pages: data.pages, size: data.size };
        } catch (e) {
          if (e.status === 401) { this.user = null; return; }
          this.pageError = e.message;
        }
      },
      onFilterCollege() { this.filters.major = ''; this.filters.class_id = ''; },
      onFilterMajor() { this.filters.class_id = ''; },
      resetFilters() {
        this.filters = { keyword: '', college: '', major: '', class_id: '', status: '' };
        this.loadStudents(1);
      },

      openStudent(s) {
        if (!this.canWrite) { this.notify('当前账号是只读的，不能修改学生信息', 'err'); return; }
        const m = this.studentModal;
        m.open = true;
        m.id = s ? s.id : null;
        m.errors = {};
        m.form = s
          ? { sno: s.sno, name: s.name, gender: s.gender, status: s.status, class_id: s.class_id,
              phone: s.phone, email: s.email, remark: s.remark }
          : this.emptyStudentForm();
        m.college = s ? s.college_id : '';
        m.major = s ? s.major_id : '';
      },

      async saveStudent() {
        if (!this.canWrite) { this.notify('当前账号是只读的，不能保存', 'err'); return; }
        const m = this.studentModal;
        m.errors = {};
        m.busy = true;
        try {
          const path = m.id ? '/api/students/' + m.id : '/api/students';
          const data = await api(path, { method: m.id ? 'PUT' : 'POST', body: m.form });
          m.open = false;
          this.notify(m.id ? '已保存修改' : '已新增学生');
          await this.loadStudents(m.id ? this.page.page : 1);
          this.loadStats();
          return data;
        } catch (e) {
          if (e.status === 401) { this.user = null; return; }
          if (e.status === 403) {
            // 权限不够（或者有人改了 DOM 硬发请求）：关掉弹窗、把列表拉回服务器上的真值
            m.open = false;
            await this.reloadAll();
            this.notify('服务器拒绝了这次修改：当前账号是只读的', 'err');
            return;
          }
          m.errors = e.fields || {};
          m.open = true;
          this.notify(e.message, 'err');
        } finally {
          m.busy = false;
        }
      },

      // ---------------- 学院/专业/班级 ----------------
      async go(view) {
        if (view === 'logs' && !this.canViewLogs) {
          this.notify('操作日志只有管理员能看', 'err');
          return;
        }
        this.view = view;
        try {
          if (view === 'colleges') await this.loadColleges();
          if (view === 'majors') { await this.loadColleges(); await this.loadMajors(); }
          if (view === 'classes') { await this.loadAllMajors(); await this.loadClasses(); }
          if (view === 'logs') await this.loadLogs();
          if (view === 'students') await this.reloadAll();
        } catch (e) {
          if (e.status === 401) this.user = null;
          else this.pageError = e.message;
        }
      },

      async loadMajors() {
        const q = this.entityCollegeFilter ? '?college=' + this.entityCollegeFilter : '';
        this.majors = (await api('/api/majors' + q)).results;
      },
      async loadClasses() {
        const q = this.entityMajorFilter ? '?major=' + this.entityMajorFilter : '';
        this.classes = (await api('/api/classes' + q)).results;
      },
      async loadLogs() {
        this.logs = (await api('/api/logs?size=100')).results;
      },

      openEntity(kind, item) {
        if (!this.canWrite) { this.notify('当前账号是只读的，不能修改基础数据', 'err'); return; }
        const m = this.entityModal;
        m.open = true;
        m.kind = kind;
        m.id = item ? item.id : null;
        m.errors = {};
        if (kind === 'college') {
          m.form = { name: item ? item.name : '', code: item ? item.code : '' };
        } else if (kind === 'major') {
          m.form = { name: item ? item.name : '', code: item ? item.code : '',
                     college_id: item ? item.college_id : (this.entityCollegeFilter || '') };
        } else {
          m.form = { name: item ? item.name : '', grade: item ? item.grade : 2024,
                     major_id: item ? item.major_id : (this.entityMajorFilter || '') };
        }
      },

      async saveEntity() {
        if (!this.canWrite) { this.notify('当前账号是只读的，不能保存', 'err'); return; }
        const m = this.entityModal;
        const base = { college: '/api/colleges', major: '/api/majors', class: '/api/classes' }[m.kind];
        m.errors = {};
        m.busy = true;
        try {
          await api(m.id ? base + '/' + m.id : base, { method: m.id ? 'PUT' : 'POST', body: m.form });
          m.open = false;
          this.notify((m.id ? '已保存' : '已新增') + this.entityLabel(m.kind));
          await this.go(this.view);
          await this.loadAllMajors();
          await this.loadAllClasses();
          this.loadStats();
        } catch (e) {
          if (e.status === 401) { this.user = null; return; }
          if (e.status === 403) {
            m.open = false;
            await this.reloadAll();
            this.notify('服务器拒绝了这次修改：当前账号是只读的', 'err');
            return;
          }
          m.errors = e.fields || {};
          this.notify(e.message, 'err');
        } finally {
          m.busy = false;
        }
      },

      // ---------------- 删除 ----------------
      askDelete(kind, item) {
        if (!this.canWrite) { this.notify('当前账号是只读的，不能删除', 'err'); return; }
        const label = { student: '学生', college: '学院', major: '专业', class: '班级' }[kind];
        const name = item.name + (item.sno ? '（' + item.sno + '）' : '');
        this.confirmModal = {
          open: true, kind, item, busy: false,
          text: '确定删除' + label + '「' + name + '」吗？',
        };
      },

      async doDelete() {
        if (!this.canWrite) { this.notify('当前账号是只读的，不能删除', 'err'); return; }
        const c = this.confirmModal;
        const base = { student: '/api/students', college: '/api/colleges',
                       major: '/api/majors', class: '/api/classes' }[c.kind];
        c.busy = true;
        try {
          await api(base + '/' + c.item.id, { method: 'DELETE' });
          c.open = false;
          this.notify('已删除');
          if (c.kind === 'student') await this.loadStudents(this.page.page);
          else await this.go(this.view);
          await this.loadAllMajors();
          await this.loadAllClasses();
          this.loadStats();
        } catch (e) {
          if (e.status === 401) { this.user = null; return; }
          c.open = false;
          if (e.status === 403) {
            await this.reloadAll();
            this.notify('服务器拒绝了这次删除：当前账号是只读的', 'err');
            return;
          }
          this.notify(e.message, 'err');
        } finally {
          c.busy = false;
        }
      },
    },

    async mounted() {
      await fetch('/api/auth/csrf', { credentials: 'same-origin' });
      await this.boot();
    },
  }).mount('#app');
})();
