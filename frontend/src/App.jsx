import { useState, useEffect } from 'react'
import { getTodos, createTodo, toggleTodo, deleteTodo } from './api'
import './App.css'

export default function App() {
  const [todos, setTodos] = useState([])
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    loadTodos()
  }, [])

  async function loadTodos() {
    try {
      setLoading(true)
      setTodos(await getTodos())
    } catch {
      setError('Could not connect to server.')
    } finally {
      setLoading(false)
    }
  }

  async function handleCreate(e) {
    e.preventDefault()
    if (!title.trim()) return
    try {
      const todo = await createTodo(title.trim(), description.trim() || null)
      setTodos([todo, ...todos])
      setTitle('')
      setDescription('')
      setError(null)
    } catch {
      setError('Failed to create todo.')
    }
  }

  async function handleToggle(todo) {
    try {
      const updated = await toggleTodo(todo.id, !todo.completed)
      setTodos(todos.map(t => t.id === updated.id ? updated : t))
    } catch {
      setError('Failed to update todo.')
    }
  }

  async function handleDelete(id) {
    try {
      await deleteTodo(id)
      setTodos(todos.filter(t => t.id !== id))
    } catch {
      setError('Failed to delete todo.')
    }
  }

  const pending = todos.filter(t => !t.completed).length
  const done = todos.filter(t => t.completed).length

  return (
    <div className="container">
      <header className="header">
        <h1>Todo App</h1>
        <p className="subtitle">React + FastAPI + PostgreSQL</p>
        <div className="stats">
          <span className="stat pending">{pending} pending</span>
          <span className="stat done">{done} done</span>
        </div>
      </header>

      <form className="form" onSubmit={handleCreate}>
        <input
          className="input"
          placeholder="What needs to be done?"
          value={title}
          onChange={e => setTitle(e.target.value)}
          required
        />
        <input
          className="input"
          placeholder="Description (optional)"
          value={description}
          onChange={e => setDescription(e.target.value)}
        />
        <button className="btn-add" type="submit">Add Todo</button>
      </form>

      {error && <div className="error">{error}</div>}

      {loading ? (
        <div className="empty">Loading...</div>
      ) : todos.length === 0 ? (
        <div className="empty">No todos yet. Add one above!</div>
      ) : (
        <ul className="todo-list">
          {todos.map(todo => (
            <li key={todo.id} className={`todo-item ${todo.completed ? 'completed' : ''}`}>
              <input
                type="checkbox"
                className="checkbox"
                checked={todo.completed}
                onChange={() => handleToggle(todo)}
              />
              <div className="todo-text">
                <span className="todo-title">{todo.title}</span>
                {todo.description && <span className="todo-desc">{todo.description}</span>}
              </div>
              <button className="btn-delete" onClick={() => handleDelete(todo.id)}>✕</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
